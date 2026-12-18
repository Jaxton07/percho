/** Metadata never includes credentials, query strings, fragments or inline data bodies. */
export function diagnosticUrl(value) {
	if (!URL.canParse(value)) return { url: "[non-URL omitted]", urlTruncated: false };
	const url = new URL(value);
	if (!["file:", "http:", "https:", "about:"].includes(url.protocol))
		return { url: `${url.protocol}[omitted]`, urlTruncated: false };
	url.username = "";
	url.password = "";
	url.search = "";
	url.hash = "";
	return { url: url.href.slice(0, 512), urlTruncated: url.href.length > 512 };
}
