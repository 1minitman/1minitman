/**
 * GAP-MOD04-43 (SECURITY): no transcoder sanitises a PDF yet (scripts, attachments, metadata), so a
 * PDF of evidence is refused in production, both the member's (MOD-04, `pdfEvidenceRefused`) and
 * the website's (MOD-14, `pdfRefused`). One flag for both (GAP-MOD14-30, P-1370); it lives in the
 * platform so the website form modules import no member module (MOD-14 rule 19). Closing
 * GAP-MOD04-43, with a sanitiser in `media.process`, is what turns this to true; staging and
 * development take PDFs already, through the placeholder.
 */
export const PDF_SANITISER_READY = false;
