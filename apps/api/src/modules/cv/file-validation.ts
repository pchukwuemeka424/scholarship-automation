import { Socket } from 'node:net';
import JSZip from 'jszip';
import { env } from '../../config/env';

export const PDF_MIME = 'application/pdf';
export const DOCX_MIME = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';

export class FileRejectedError extends Error {}

export interface ScanResult {
  status: 'clean' | 'structural_only' | 'rejected';
  engine: string;
  findings: string[];
}

/** Determine the file type from content, ignoring the client-provided MIME type. */
export async function sniffCvType(buf: Buffer, filename: string): Promise<typeof PDF_MIME | typeof DOCX_MIME> {
  const ext = filename.toLowerCase().split('.').pop();
  if (buf.subarray(0, 5).toString('latin1') === '%PDF-') {
    if (ext !== 'pdf') throw new FileRejectedError('File extension does not match PDF content');
    return PDF_MIME;
  }
  if (buf[0] === 0x50 && buf[1] === 0x4b && buf[2] === 0x03 && buf[3] === 0x04) {
    if (ext !== 'docx') throw new FileRejectedError('File extension does not match DOCX content');
    let zip: JSZip;
    try {
      zip = await JSZip.loadAsync(buf, { checkCRC32: false });
    } catch {
      throw new FileRejectedError('Corrupt DOCX archive');
    }
    if (!zip.file('word/document.xml') || !zip.file('[Content_Types].xml')) {
      throw new FileRejectedError('Not a valid Word document');
    }
    return DOCX_MIME;
  }
  throw new FileRejectedError('Only PDF and DOCX CVs are accepted');
}

const PDF_BLOCKERS: [RegExp, string][] = [
  [/\/JavaScript/i, 'pdf_javascript'],
  [/\/JS\s*[(<]/i, 'pdf_javascript'],
  [/\/Launch/i, 'pdf_launch_action'],
  [/\/EmbeddedFile/i, 'pdf_embedded_file'],
  [/\/RichMedia/i, 'pdf_rich_media'],
];

/** Structural malware heuristics: active content in PDFs, macros/embeddings in DOCX, zip bombs. */
export async function structuralScan(buf: Buffer, mime: string): Promise<string[]> {
  const findings: string[] = [];
  if (mime === PDF_MIME) {
    const raw = buf.toString('latin1');
    for (const [re, label] of PDF_BLOCKERS) if (re.test(raw) && !findings.includes(label)) findings.push(label);
    if (/\/Encrypt\b/.test(raw)) findings.push('pdf_encrypted');
  } else {
    const zip = await JSZip.loadAsync(buf, { checkCRC32: false });
    let uncompressed = 0;
    zip.forEach((path, file) => {
      const size = (file as unknown as { _data?: { uncompressedSize?: number } })._data?.uncompressedSize ?? 0;
      uncompressed += size;
      if (/vbaproject\.bin$/i.test(path)) findings.push('docx_macros');
      if (path.startsWith('word/embeddings/')) findings.push('docx_embedded_object');
      if (/activeX/i.test(path)) findings.push('docx_activex');
    });
    if (uncompressed > 50 * 1024 * 1024) findings.push('docx_zip_bomb');
  }
  return [...new Set(findings)];
}

/** Scan with ClamAV (clamd INSTREAM) when CLAMAV_HOST is configured. */
export function clamavScan(buf: Buffer): Promise<{ infected: boolean; signature?: string } | null> {
  const host = env().CLAMAV_HOST;
  if (!host) return Promise.resolve(null);
  return new Promise((resolve, reject) => {
    const socket = new Socket();
    let response = '';
    socket.setTimeout(30_000);
    socket.connect(env().CLAMAV_PORT, host, () => {
      socket.write('zINSTREAM\0');
      const chunkSize = 64 * 1024;
      for (let i = 0; i < buf.length; i += chunkSize) {
        const chunk = buf.subarray(i, i + chunkSize);
        const len = Buffer.alloc(4);
        len.writeUInt32BE(chunk.length);
        socket.write(len);
        socket.write(chunk);
      }
      socket.write(Buffer.alloc(4));
    });
    socket.on('data', (d) => (response += d.toString()));
    socket.on('end', () => {
      const r = response.replace(/\0/g, '').trim();
      if (r.endsWith('OK')) resolve({ infected: false });
      else if (r.includes('FOUND')) resolve({ infected: true, signature: r.replace(/^stream:\s*/, '').replace(/\s*FOUND$/, '') });
      else reject(new Error(`Unexpected ClamAV response: ${r}`));
    });
    socket.on('timeout', () => {
      socket.destroy();
      reject(new Error('ClamAV scan timed out'));
    });
    socket.on('error', reject);
  });
}

const BLOCKING = new Set(['pdf_javascript', 'pdf_launch_action', 'pdf_embedded_file', 'pdf_rich_media', 'docx_macros', 'docx_embedded_object', 'docx_activex', 'docx_zip_bomb', 'pdf_encrypted']);

export async function scanFile(buf: Buffer, mime: string): Promise<ScanResult> {
  const findings = await structuralScan(buf, mime);
  if (findings.some((f) => BLOCKING.has(f))) return { status: 'rejected', engine: 'structural', findings };
  const av = await clamavScan(buf);
  if (av?.infected) return { status: 'rejected', engine: 'clamav', findings: [...findings, `clamav:${av.signature}`] };
  return av ? { status: 'clean', engine: 'clamav+structural', findings } : { status: 'structural_only', engine: 'structural', findings };
}
