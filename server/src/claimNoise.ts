/** Shared noise filters for claim candidates / createClaim. */

export function isNoiseClaimBody(body: string): boolean {
  const b = (body || "").trim();
  if (!b || b.length < 16) return true;
  if (/\bsession armed\b/i.test(b)) return true;
  if (/\bactive\.json\b/i.test(b)) return true;
  if (/\bpreloaded\b/i.test(b) && /pack|doctrine|surface/i.test(b)) return true;
  if (/^test[,:]?\s/i.test(b) || /what's been preloaded/i.test(b)) return true;
  if (/\bknot please\b/i.test(b)) return true;
  if (/^###?\s*(User|Assistant)/i.test(b)) return true;
  if (/^#\s*Transcript/i.test(b)) return true;
  if (/\bPack has claims\b/i.test(b)) return true;
  if (/^\(full reply in chat\)/i.test(b)) return true;
  if (/^_Paste or export session transcript/i.test(b)) return true;
  if (/^Logged both sessions to vault/i.test(b) && b.length < 100) return true;
  if (/^Attachments:\s*IMG_/i.test(b)) return true;
  if (/^Knot complete\./i.test(b)) return true;
  if (/^Knot sealed/i.test(b)) return true;
  if (/\?\s*$/.test(b) && b.length < 80) return true;
  return false;
}
