import hmac
import os

from fastapi import FastAPI, File, Header, HTTPException, UploadFile

from parser import RejectedFile, parse_cv

MAX_BYTES = int(os.environ.get("CV_MAX_BYTES", 5 * 1024 * 1024))
PARSER_TOKEN = os.environ.get("PARSER_TOKEN", "")

app = FastAPI(title="ScholarPilot CV Parser", docs_url=None, redoc_url=None)


@app.get("/health")
def health():
    import fitz

    ocr = True
    try:
        fitz.get_tessdata()
    except Exception:  # noqa: BLE001
        ocr = False
    return {"status": "ok", "pymupdf": fitz.VersionBind, "ocr_available": ocr}


@app.post("/parse")
async def parse(file: UploadFile = File(...), x_parser_token: str = Header(default="")):
    if PARSER_TOKEN and not hmac.compare_digest(x_parser_token, PARSER_TOKEN):
        raise HTTPException(status_code=401, detail="Invalid parser token")
    data = await file.read(MAX_BYTES + 1)
    if len(data) > MAX_BYTES:
        raise HTTPException(status_code=413, detail="File too large")
    try:
        return parse_cv(data).to_dict()
    except RejectedFile as exc:
        raise HTTPException(status_code=422, detail=exc.reason) from exc
