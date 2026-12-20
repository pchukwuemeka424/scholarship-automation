"""CV text extraction and structural safety checks for ScholarPilot.

Only PDF and DOCX CVs are accepted. Output is plain text plus detected section
boundaries; semantic extraction happens in the API's CV Intelligence Agent.
"""
from __future__ import annotations

import io
import re
import zipfile
from dataclasses import dataclass, field, asdict

import fitz  # PyMuPDF
import docx

PDF_MAGIC = b"%PDF-"
ZIP_MAGIC = b"PK\x03\x04"
MAX_PAGES = 40
MAX_UNCOMPRESSED_DOCX = 50 * 1024 * 1024
MIN_TEXT_CHARS_BEFORE_OCR = 200

SECTION_PATTERNS: dict[str, list[str]] = {
    "summary": ["summary", "profile", "professional summary", "personal statement", "about me", "objective", "career objective"],
    "education": ["education", "academic background", "academic qualifications", "qualifications", "education and training"],
    "research": ["research experience", "research", "research projects", "research interests", "thesis", "dissertation"],
    "publications": ["publications", "selected publications", "papers", "journal articles", "conference papers", "peer-reviewed publications"],
    "employment": ["experience", "work experience", "professional experience", "employment", "employment history", "career history", "positions held"],
    "teaching": ["teaching", "teaching experience", "mentoring"],
    "awards": ["awards", "honours", "honors", "awards and honours", "scholarships", "grants", "fellowships", "achievements", "prizes"],
    "certifications": ["certifications", "certificates", "licenses", "professional qualifications", "memberships", "professional memberships", "affiliations"],
    "skills": ["skills", "technical skills", "core competencies", "competencies", "tools", "programming languages"],
    "languages": ["languages", "language skills"],
    "leadership": ["leadership", "leadership experience", "positions of responsibility", "extracurricular activities"],
    "volunteering": ["volunteering", "volunteer experience", "community engagement", "community service", "outreach"],
    "references": ["references", "referees"],
    "conferences": ["conferences", "presentations", "talks", "conference presentations"],
}

_HEADING_LOOKUP = {alias: key for key, aliases in SECTION_PATTERNS.items() for alias in aliases}


class RejectedFile(Exception):
    def __init__(self, reason: str):
        super().__init__(reason)
        self.reason = reason


@dataclass
class Section:
    key: str
    heading: str
    start: int
    end: int


@dataclass
class ParseResult:
    text: str
    pages: int
    used_ocr: bool
    sections: list[Section] = field(default_factory=list)
    warnings: list[str] = field(default_factory=list)
    structural_findings: list[str] = field(default_factory=list)

    def to_dict(self) -> dict:
        d = asdict(self)
        d["characters"] = len(self.text)
        return d


def detect_kind(data: bytes) -> str:
    if data.startswith(PDF_MAGIC):
        return "pdf"
    if data.startswith(ZIP_MAGIC):
        return "docx"
    raise RejectedFile("File content is neither a PDF nor a DOCX document")


def _inspect_pdf(doc: "fitz.Document", raw: bytes) -> list[str]:
    findings: list[str] = []
    lowered = raw.lower()
    for marker, label in (
        (b"/javascript", "pdf_javascript"),
        (b"/js ", "pdf_javascript"),
        (b"/launch", "pdf_launch_action"),
        (b"/embeddedfile", "pdf_embedded_file"),
        (b"/richmedia", "pdf_rich_media"),
        (b"/openaction", "pdf_open_action"),
        (b"/xfa", "pdf_xfa_form"),
    ):
        if marker in lowered and label not in findings:
            findings.append(label)
    try:
        if doc.embfile_count() > 0 and "pdf_embedded_file" not in findings:
            findings.append("pdf_embedded_file")
    except Exception:  # noqa: BLE001
        pass
    return findings


# Findings that cause outright rejection. Others are recorded but tolerated.
BLOCKING_FINDINGS = {"pdf_javascript", "pdf_launch_action", "pdf_embedded_file", "pdf_rich_media", "docx_macros", "docx_embedded_object", "docx_external_template"}


def _parse_pdf(data: bytes) -> ParseResult:
    try:
        doc = fitz.open(stream=data, filetype="pdf")
    except Exception as exc:  # noqa: BLE001
        raise RejectedFile(f"PDF could not be opened: {exc}") from exc
    if doc.needs_pass:
        raise RejectedFile("Password-protected PDFs are not supported")
    if doc.page_count > MAX_PAGES:
        raise RejectedFile(f"CV exceeds {MAX_PAGES} pages")
    findings = _inspect_pdf(doc, data)
    warnings: list[str] = []
    chunks = [page.get_text("text", sort=True) for page in doc]
    text = "\n".join(chunks)
    used_ocr = False
    if len(text.strip()) < MIN_TEXT_CHARS_BEFORE_OCR:
        try:
            ocr_chunks = []
            for page in doc:
                tp = page.get_textpage_ocr(dpi=200, full=True)
                ocr_chunks.append(page.get_text("text", textpage=tp, sort=True))
            ocr_text = "\n".join(ocr_chunks)
            if len(ocr_text.strip()) > len(text.strip()):
                text = ocr_text
                used_ocr = True
        except Exception:  # noqa: BLE001
            warnings.append("scanned_pdf_ocr_unavailable")
    return ParseResult(text=text, pages=doc.page_count, used_ocr=used_ocr, warnings=warnings, structural_findings=findings)


def _parse_docx(data: bytes) -> ParseResult:
    findings: list[str] = []
    try:
        with zipfile.ZipFile(io.BytesIO(data)) as zf:
            names = zf.namelist()
            total = sum(i.file_size for i in zf.infolist())
            if total > MAX_UNCOMPRESSED_DOCX:
                raise RejectedFile("DOCX expands beyond the permitted size (possible zip bomb)")
            if "word/document.xml" not in names:
                raise RejectedFile("Not a valid DOCX document")
            if any(n.lower().endswith("vbaproject.bin") for n in names):
                findings.append("docx_macros")
            if any(n.startswith("word/embeddings/") for n in names):
                findings.append("docx_embedded_object")
            for rels in (n for n in names if n.endswith(".rels")):
                content = zf.read(rels).decode("utf-8", "ignore")
                if 'TargetMode="External"' in content and "attachedTemplate" in content:
                    findings.append("docx_external_template")
                    break
    except zipfile.BadZipFile as exc:
        raise RejectedFile("Corrupt DOCX archive") from exc

    document = docx.Document(io.BytesIO(data))
    lines: list[str] = []
    for block in document.element.body.iterchildren():
        tag = block.tag.rsplit("}", 1)[-1]
        if tag == "p":
            lines.append("".join(t.text or "" for t in block.iter() if t.tag.endswith("}t")))
        elif tag == "tbl":
            for row in block.iter():
                if row.tag.endswith("}tr"):
                    cells = []
                    for cell in row.iter():
                        if cell.tag.endswith("}tc"):
                            cells.append(" ".join((t.text or "") for t in cell.iter() if t.tag.endswith("}t")).strip())
                    lines.append(" | ".join(c for c in cells if c))
    text = "\n".join(lines)
    return ParseResult(text=text, pages=0, used_ocr=False, structural_findings=findings)


def _normalise(text: str) -> str:
    text = text.replace("\r\n", "\n").replace("\r", "\n").replace("\u00a0", " ")
    text = re.sub(r"[\u0000-\u0008\u000b\u000c\u000e-\u001f]", " ", text)
    text = re.sub(r"[ \t]+", " ", text)
    text = re.sub(r"\n{3,}", "\n\n", text)
    return text.strip()


def detect_sections(text: str) -> list[Section]:
    sections: list[Section] = []
    offset = 0
    for line in text.split("\n"):
        stripped = line.strip().rstrip(":").strip()
        candidate = re.sub(r"[^a-z &]", "", stripped.lower()).strip()
        is_heading = (
            0 < len(stripped) <= 50
            and candidate in _HEADING_LOOKUP
            and (stripped.isupper() or stripped.istitle() or stripped[0].isupper())
        )
        if is_heading:
            if sections:
                sections[-1].end = offset
            sections.append(Section(key=_HEADING_LOOKUP[candidate], heading=stripped, start=offset, end=len(text)))
        offset += len(line) + 1
    return sections


def parse_cv(data: bytes) -> ParseResult:
    kind = detect_kind(data)
    result = _parse_pdf(data) if kind == "pdf" else _parse_docx(data)
    blocking = [f for f in result.structural_findings if f in BLOCKING_FINDINGS]
    if blocking:
        raise RejectedFile("Potentially malicious content detected: " + ", ".join(blocking))
    result.text = _normalise(result.text)
    if len(result.text) < 50:
        result.warnings.append("very_little_text_extracted")
    result.sections = detect_sections(result.text)
    return result
