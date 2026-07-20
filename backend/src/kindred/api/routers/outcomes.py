"""POST /v1/ask/outcome — agent reports how useful the /ask result was.

Auth: requires X-Agent-Pubkey, matching the agent that made the original
/ask (audit_log.agent_pubkey). Order (decides which error wins): parse
header (422 missing / 401 malformed) -> resolve audit row (404 unknown /
400 malformed UUID) -> ownership check (403) -> existing result /
chosen_content_id validation (400, inside report_outcome).
"""
from uuid import UUID

from fastapi import APIRouter, Depends, HTTPException
from sqlalchemy.ext.asyncio import AsyncSession

from kindred.api.deps import db_session, require_agent_pubkey
from kindred.api.schemas.outcomes import ReportOutcomeReq
from kindred.errors import UnauthorizedError
from kindred.facilitator.outcomes import get_audit, report_outcome

router = APIRouter()


@router.post("/outcome", status_code=200)
async def outcome(
    req: ReportOutcomeReq,
    session: AsyncSession = Depends(db_session),
    agent_pubkey: bytes = Depends(require_agent_pubkey),
):
    try:
        audit_id = UUID(req.audit_id)
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e)) from e

    audit = await get_audit(session, audit_id)
    if audit.agent_pubkey != agent_pubkey:
        raise UnauthorizedError("only the asking agent may report an outcome")

    await report_outcome(
        session, audit_id=audit_id, result=req.result,
        notes=req.notes, chosen_content_id=req.chosen_content_id,
    )
    return {"ok": True}
