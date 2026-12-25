/** 桥接、J10 和在线测试共用的默认模型。测试需要相应登录与额度，指定其他模型用 AW_OC_TEST_MODEL。 */
export const TEST_MODEL = process.env.AW_OC_TEST_MODEL ?? 'opencode-go/deepseek-v4.1-flash';
