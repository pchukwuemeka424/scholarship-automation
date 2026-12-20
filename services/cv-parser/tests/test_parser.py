import io
import sys
import zipfile
from pathlib import Path

import docx
import fitz
import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from parser import RejectedFile, detect_sections, parse_cv  # noqa: E402

CV_TEXT = """Amara Okafor
amara.okafor@example.org

EDUCATION
MSc Data Science, University of Lagos, Nigeria, 2021 - 2023
Distinction

PUBLICATIONS
Okafor A., Smith J. Flood prediction with graph networks. Journal of Hydrology, 2023. doi:10.1016/j.jhydrol.2023.129999

SKILLS
Python, R, PyTorch
"""


def make_pdf(text: str, extra: bytes | None = None) -> bytes:
    doc = fitz.open()
    page = doc.new_page()
    page.insert_text((50, 72), text, fontsize=10)
    data = doc.tobytes()
    if extra:
        data = data.replace(b"%%EOF", extra + b"\n%%EOF")
    return data


def make_docx(text: str, macro: bool = False) -> bytes:
    d = docx.Document()
    for line in text.split("\n"):
        d.add_paragraph(line)
    buf = io.BytesIO()
    d.save(buf)
    if not macro:
        return buf.getvalue()
    out = io.BytesIO()
    with zipfile.ZipFile(io.BytesIO(buf.getvalue())) as src, zipfile.ZipFile(out, "w") as dst:
        for item in src.infolist():
            dst.writestr(item, src.read(item.filename))
        dst.writestr("word/vbaProject.bin", b"fake macro")
    return out.getvalue()


def test_pdf_extracts_text_and_sections():
    result = parse_cv(make_pdf(CV_TEXT))
    assert "Amara Okafor" in result.text
    keys = [s.key for s in result.sections]
    assert keys == ["education", "publications", "skills"]
    assert result.pages == 1
    assert result.used_ocr is False


def test_docx_extracts_text_and_sections():
    result = parse_cv(make_docx(CV_TEXT))
    assert "University of Lagos" in result.text
    assert [s.key for s in result.sections] == ["education", "publications", "skills"]


def test_rejects_non_cv_formats():
    with pytest.raises(RejectedFile):
        parse_cv(b"\x89PNG\r\n\x1a\n not a cv")


def test_rejects_docx_with_macros():
    with pytest.raises(RejectedFile, match="docx_macros"):
        parse_cv(make_docx(CV_TEXT, macro=True))


def test_rejects_pdf_with_javascript():
    with pytest.raises(RejectedFile, match="pdf_javascript"):
        parse_cv(make_pdf(CV_TEXT, extra=b"1 0 obj << /S /JavaScript /JS (app.alert(1)) >> endobj"))


def test_section_detection_ignores_long_lines():
    text = "Education is something I care about deeply and write about at length\nEDUCATION\nBSc"
    secs = detect_sections(text)
    assert len(secs) == 1 and secs[0].heading == "EDUCATION"
