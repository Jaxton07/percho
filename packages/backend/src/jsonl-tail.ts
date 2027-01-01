export const AUDIT_ROTATE_BYTES = 1024 * 1024;
const AUDIT_TAIL_BYTES = 512 * 1024;
const LF = 0x0a;

/** Keep the newest contiguous complete lines, without cutting UTF-8 text or decoding it. */
export function jsonlAuditTail(bytes: Buffer): Buffer {
	const end = bytes.lastIndexOf(LF) + 1;
	const start = Math.max(0, end - AUDIT_TAIL_BYTES);
	if (start === 0 || bytes[start - 1] === LF) return bytes.subarray(start, end);
	return bytes.subarray(bytes.indexOf(LF, start) + 1, end);
}
