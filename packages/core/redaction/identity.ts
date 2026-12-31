/**
 * The form a stored native identity takes when it cannot be kept as it is. A leaf module: the
 * zero-dependency hook bundle reads it to recognise its own session.
 */
import { createHash } from "node:crypto";

/** Lower-case hex SHA-256 of one string, the digest every stored identity and fingerprint uses. */
export const sha256Hex = (value: string): string =>
  createHash("sha256").update(value).digest("hex");
/** The digest a native identity (session, agent or tool-use id) is stored and matched under. */
export const identityDigest = (value: string): string => sha256Hex(value);
// This namespace is reserved for server-generated identities. Keeping it stable
// prevents rescans from hashing a previous digest when policies match its prefix.
const redactedIdentityPattern = /^redacted-[a-f0-9]{64}$/;
/** The projected form of a native identity: `redacted-` plus its SHA-256 digest. */
export const redactedIdentity = (hash: string): string => `redacted-${hash}`;
export const isRedactedIdentity = (value: string): boolean =>
  redactedIdentityPattern.test(value);
