import { createHash } from 'node:crypto';
const hash = (value) => createHash('sha256').update(value).digest('hex');
export function faqGrant({
  organizationId,
  id,
  faqToken,
  expires = new Date(Date.now() + 86400000).toISOString(),
}) {
  const scope = hash(['CUSTOMER', 'faq:decide', organizationId, id].join(':'));
  return {
    AMANO_FAQ_TOKEN_SHA256: hash([scope, expires, faqToken].join(':')),
    AMANO_FAQ_TOKEN_EXPIRES_AT: expires,
  };
}
