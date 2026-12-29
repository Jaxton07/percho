import type { SpeechPack } from "../dictation/pack";

export const kokoroPack: SpeechPack = {
	folder: "reading",
	key: "kokoro-zh-en",
	name: "kokoro-int8-multi-lang-v1_1",
	bytes: 147082503,
	digest: "6ea79a9e7384721688b715d0fd4075a057559ca98e82b17760ead993918c777c",
	files: {
		"model.int8.onnx": "6fecfd4acbca77f759df4236dfd67b029942147cc04c033999e794d950cad467",
		"voices.bin": "e64a5a581d8c2a350d848f51c3121657cd83aa07ed6109172177345874a7244c",
		"tokens.txt": "931ab2df2400cd65d580a22402024c2347ced8ae9ea300e545144b1aacc48e14",
		"lexicon-us-en.txt": "7daaab53a181be9885b853a8582bf1838186317e5dadacbcef9c426d6fa0da14",
		"lexicon-zh.txt": "b8a5355d282c26b2e6b739c79dcf9a899f92abd7af3361f4039684b384da9486",
		"date-zh.fst": "eb8aa079ae3cb81d8f4404992f39d61a0cb990947512b5b8d1e54d1f6980e718",
		"phone-zh.fst": "1ac2b6fa56b1442320c4de7db08353bab8963a2b57f365eebcdd3a2d3562f8d7",
		"number-zh.fst": "743f402181fcfebf76cc2f0546b71fa26476e626fbe4e460fb7b4c3a7a8bd5bd",
		LICENSE: "cfc7749b96f63bd31c3c42b5c471bf756814053e847c10f3eb003417bc523d30",
		"README.md": "e2d39356ea4d67ac15c39a7e5a238ea12b0f6fb8a55bb0c87bc2f659eb1cf7ac",
	},
};
export const KOKORO_URL = `https://github.com/k2-fsa/sherpa-onnx/releases/download/tts-models/${kokoroPack.name}.tar.bz2`;
