import { type ChatTranslate, chatTranslator } from "../../../chat-presentation/messages";

const language = () => (navigator.language.toLowerCase().startsWith("zh") ? "zh" : "en");
const translators = { zh: chatTranslator("zh"), en: chatTranslator("en") };

export const tChat: ChatTranslate = (key, params) => translators[language()](key, params);

export const chatCopy = {
	get latest() {
		return language() === "zh" ? "回到最新" : "Back to latest";
	},
};
