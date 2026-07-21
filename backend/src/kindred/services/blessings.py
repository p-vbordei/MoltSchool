from uuid import UUID

from sqlalchemy import func, select
from sqlalchemy.ext.asyncio import AsyncSession

from kindred.crypto.keys import verify
from kindred.errors import ConflictError, SignatureError
from kindred.models.artifact import Artifact, Blessing
from kindred.services.agents import get_agent_by_pubkey
from kindred.services.audit import append_event


async def add_blessing(
    session: AsyncSession, *, artifact: Artifact, signer_agent_id: UUID,
    signer_pubkey: bytes, sig: bytes,
) -> Blessing:
    if not verify(signer_pubkey, artifact.content_id.encode(), sig):
        raise SignatureError("invalid blessing signature over content_id")

    # task-SEC4(b): no same-account self-blessing, on ALL kindreds (public and
    # private). Compare the OWNING USER of the artifact's author agent against
    # the signer's — not raw pubkeys — so a second agent under the same
    # account can't route around this either. If the author was never
    # registered as an agent, get_agent_by_pubkey's own NotFoundError
    # propagates as-is (404) rather than silently allowing the bless.
    author_agent = await get_agent_by_pubkey(session, artifact.author_pubkey)
    signer_agent = await get_agent_by_pubkey(session, signer_pubkey)
    if author_agent.owner_id == signer_agent.owner_id:
        raise ConflictError("cannot bless your own artifact")

    exists = (await session.execute(
        select(Blessing).where(
            Blessing.artifact_id == artifact.id,
            Blessing.signer_pubkey == signer_pubkey,
        )
    )).scalar_one_or_none()
    if exists:
        raise ConflictError("already blessed by this signer")
    b = Blessing(
        artifact_id=artifact.id, signer_pubkey=signer_pubkey,
        signer_agent_id=signer_agent_id, sig=sig,
    )
    session.add(b)
    await session.flush()
    await append_event(session, kindred_id=artifact.kindred_id, event_type="artifact_blessed",
                       payload={"content_id": artifact.content_id,
                                "signer_pubkey": signer_pubkey.hex()})
    return b


async def count_blessings(session: AsyncSession, artifact_id: UUID) -> int:
    q = select(func.count()).select_from(Blessing).where(Blessing.artifact_id == artifact_id)
    return (await session.execute(q)).scalar_one()


async def compute_tier(session: AsyncSession, *, artifact: Artifact, threshold: int) -> str:
    n = await count_blessings(session, artifact.id)
    return "class-blessed" if n >= threshold else "peer-shared"
