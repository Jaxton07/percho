// This pack only includes Chinese number transducers. Expand English numbers
// before those rules see the text, including version components and leading zeros.
const small =
	"zero one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen seventeen eighteen nineteen".split(
		" ",
	);
const tens = "zero ten twenty thirty forty fifty sixty seventy eighty ninety".split(" ");
const digits = (s: string) => Array.from(s, (d) => small[Number(d)]).join(" ");
function cardinal(n: number): string {
	if (n < 20) return small[n] ?? "";
	const unit = n < 100 ? 10 : n < 1000 ? 100 : 1000;
	const head = Math.floor(n / unit);
	const prefix = unit === 10 ? tens[head] : small[head] + (unit === 100 ? " hundred" : " thousand");
	return n % unit ? `${prefix} ${cardinal(n % unit)}` : String(prefix);
}

function englishNumber(value: string) {
	const [whole = "", ...fraction] = value.replaceAll(",", "").split(".");
	const integer = whole.length > 4 || /^0\d/.test(whole) ? digits(whole) : cardinal(Number(whole));
	return [integer, ...fraction.map(digits)].join(" point ");
}

// Unknown words are otherwise silently dropped by Kokoro's lexicon frontend.
const terms = new Map([
	["github", "git hub"],
	["openai", "open A I"],
	["percho", "perch oh"],
	["typescript", "type script"],
	["javascript", "java script"],
	["chatgpt", "chat G P T"],
]);
export function pronounce(text: string, english: boolean, lexicon: ReadonlySet<string>) {
	let line = text.replaceAll("’", "'").replace(/node\.js/gi, "node J S");
	if (english)
		line = line
			.replace(/([A-Za-z])(?=\d)|(\d)(?=[A-Za-z])/g, "$& ")
			.replace(/(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)*/g, englishNumber)
			.replaceAll("%", " percent");
	return line.replace(/[A-Za-z]+(?:'[A-Za-z]+)*/g, (word) => {
		const key = word.toLowerCase();
		if (lexicon.has(key)) return word;
		const term = terms.get(key);
		if (term) return term;
		const parts = word.replace(/([a-z])([A-Z])/g, "$1 $2").split(/[ ']/);
		return parts.map((part) => (lexicon.has(part.toLowerCase()) ? part : [...part].join(" "))).join(" ");
	});
}
