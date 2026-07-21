from fastapi import APIRouter, Depends
from sqlalchemy.ext.asyncio import AsyncSession

from kindred.api.deps import db_session
from kindred.api.schemas.blessings import AddBlessingReq
from kindred.crypto.keys import str_to_pubkey
from kindred.facilitator.policy import require_agent_authorized
from kindred.services.agents import get_agent_by_pubkey
from kindred.services.artifacts import get_artifact
from kindred.services.blessings import add_blessing
from kindred.services.kindreds import get_kindred_by_slug

router = APIRouter()


@router.post("/{slug}/artifacts/{content_id:path}/bless", status_code=201)
async def bless(
    slug: str,
    content_id: str,
    req: AddBlessingReq,
    session: AsyncSession = Depends(db_session),
):
    k = await get_kindred_by_slug(session, slug)
    art = await get_artifact(session, content_id)
    signer_pk = str_to_pubkey(req.signer_pubkey)
    if not k.is_public:
        # task-SEC4(a): mirrors upload's gate (routers/artifacts.py::upload) —
        # the signer must already be a member of a private kindred.
        # action="contribute" for the same reason (the scope `kin join`
        # actually grants). Public kindreds: unchanged.
        await require_agent_authorized(
            session, agent_pubkey=signer_pk, kindred_id=k.id,
            kindred_slug=slug, action="contribute",
        )
    agent = await get_agent_by_pubkey(session, signer_pk)
    b = await add_blessing(
        session,
        artifact=art,
        signer_agent_id=agent.id,
        signer_pubkey=signer_pk,
        sig=bytes.fromhex(req.sig),
    )
    return {"blessing_id": str(b.id)}
