/**
 * 工作台 RPC 失败时，服务端把 Herdr 的错误原样转成 `"<code>: <message>"`（code 为 herdr_error），
 * 外面可能还包着一层连接说明。判断「这个 Herdr 不认识该方法」和服务端 internal/herdr 的
 * IsUnsupportedError 保持同一套规则：只认明确的方法拒绝，超时、参数错误、pane 不存在都不算。
 */
export function herdrMethodUnsupported(error: unknown, method: string) {
  const message = (error instanceof Error ? error.message : String(error ?? '')).toLowerCase()
  if (/(^|[^a-z_])(unknown_method|method_not_found|unsupported_method)\b/.test(message)) return true
  if (/(^|[^a-z_])unsupported:/.test(message)) return message.includes('method')
  if (!message.includes('invalid_request')) return false
  // serde 报未知的枚举值时，只有方法名本身是未知值才说明接口不存在。
  return message.includes('unknown method') || message.includes(`unknown variant \`${method}\``) || message.includes(`unknown variant "${method}"`)
}
