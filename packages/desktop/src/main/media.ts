export function mediaResponse(
	request: Request,
	{ mime, size }: { mime: string; size: number },
	read: (start: number, end: number) => Promise<Uint8Array>,
) {
	const range = request.headers.get("range");
	const headers = new Headers({
		"Content-Type": mime,
		"Access-Control-Allow-Origin": "*",
		"Accept-Ranges": "bytes",
		"Cache-Control": "no-store",
		"X-Content-Type-Options": "nosniff",
	});
	let start = 0,
		end = size - 1;
	if (range) {
		const m = /^bytes=(\d*)-(\d*)$/i.exec(range);
		start = m?.[1] ? Number(m[1]) : Math.max(0, size - Number(m?.[2]));
		if (m?.[1] && m[2]) end = Math.min(end, Number(m[2]));
		if (!m || start > end)
			return new Response(null, { status: 416, headers: { "Content-Range": `bytes */${size}` } });
		headers.set("Content-Range", `bytes ${start}-${end}/${size}`);
	}
	headers.set("Content-Length", String(end - start + 1));
	const body =
		request.method === "HEAD"
			? null
			: new ReadableStream({
					async pull(controller) {
						if (request.signal.aborted) {
							controller.close();
							return;
						}
						const bytes = await read(start, Math.min(end, start + 512 * 1024 - 1));
						if (!bytes.length) throw Error("Media truncated");
						controller.enqueue(bytes);
						start += bytes.length;
						if (start > end) controller.close();
					},
				});
	return new Response(body, { headers, status: range ? 206 : 200 });
}
