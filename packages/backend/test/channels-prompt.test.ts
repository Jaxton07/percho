import { expect, test } from "vitest";
import { CHANNEL_POST_RULES } from "../src/tools/channels/prompt";

test("channel speaking rules cover explicit requests and roleplay without wakeup loops", () => {
	for (const rule of [
		"默认只发送有用的新信息",
		"不主动确认、客套或重复",
		"不回应其他会话的纯确认",
		"用户明确要求回复、确认或测试时按要求回复",
		"同一要求只回复一次",
		"不因他人回复而接话",
		"无需行动时直接结束",
		"用户明确要求在频道角色扮演时",
		"以上发言限制在扮演范围内不适用",
		"优先真实还原人物、自然互动",
		"遵守用户规定的轮次、频率和停止要求",
		"不因自动唤醒而无休止自行对话",
	]) {
		expect(CHANNEL_POST_RULES).toContain(rule);
	}
});
