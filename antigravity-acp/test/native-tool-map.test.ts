import { afterEach, beforeEach, expect, test } from "bun:test"
import { sanitizeForNonAcpModel } from "../src/history-sanitizer.js"
import { mapNativeTool } from "../src/native-tool-map.js"

let previousNativeTools: string | undefined
beforeEach(() => {
  previousNativeTools = process.env.ANTIGRAVITY_ACP_NATIVE_TOOLS
  delete process.env.ANTIGRAVITY_ACP_NATIVE_TOOLS
})
afterEach(() => {
  if (previousNativeTools === undefined) delete process.env.ANTIGRAVITY_ACP_NATIVE_TOOLS
  else process.env.ANTIGRAVITY_ACP_NATIVE_TOOLS = previousNativeTools
})

const examples = [
  ["RUN_COMMAND", "other", { CommandLine: "pwd", Summary: "Current directory", Cwd: "/repo" },
    "shell", { command: "pwd", workdir: "/repo" }],
  ["run_command", "execute", { CommandLine: "pwd", WaitMsBeforeAsync: 1_000, toolSummary: "Print directory" },
    "shell", { command: "pwd" }],
  ["execute", undefined, { cmd: "pwd" }, "shell", { command: "pwd" }],
  ["read_file", "read", { AbsolutePath: "/repo/a", StartLine: 2, EndLine: 8 },
    "read", { path: "/repo/a", offset: 2, limit: 6 }],
  ["read_file", "read", { Path: "/repo/a" }, "read", { path: "/repo/a" }],
  ["view_file", undefined, { target_file: "/repo/a", start_line: 3 },
    "read", { path: "/repo/a", offset: 3 }],
  ["write_to_file", "edit", { TargetFile: "/repo/a", CodeContent: "" },
    "write", { path: "/repo/a", content: "" }],
  ["write_file", "other", { Path: "/repo/a", Content: "one\n", Overwrite: true },
    "write", { path: "/repo/a", content: "one\n" }],
  ["edit_file", "edit", { TargetFile: "/repo/a", TargetContent: "before", ReplacementContent: "" },
    "edit", { path: "/repo/a", oldString: "before", newString: "" }],
  ["edit_file", "edit", { Path: "/repo/a", Target: "before", Replacement: "after" },
    "edit", { path: "/repo/a", oldString: "before", newString: "after" }],
  ["replace_file_content", "edit", { path: "/repo/a", old_string: "a", new_string: "b" },
    "edit", { path: "/repo/a", oldString: "a", newString: "b" }],
  ["multi_replace_file_content", "edit", {
    target_file: "/repo/a", replacement_chunks: [{ target_content: "a", replacement_content: "b" }],
  }, "edit", { path: "/repo/a", oldString: "a", newString: "b" }],
  ["grep_search", "search", { Query: "needle", SearchPath: "/repo" },
    "grep", { pattern: "needle", path: "/repo" }],
  ["search", undefined, { query: "needle" }, "grep", { pattern: "needle" }],
  ["find_by_name", "search", { Pattern: "*.ts", SearchDirectory: "/repo" },
    "glob", { pattern: "*.ts", path: "/repo" }],
  ["list_dir", "read", { directoryPath: "/repo" }, "list", { path: "/repo" }],
  ["read_url_content", "fetch", { Url: "https://example.com" },
    "webfetch", { url: "https://example.com" }],
  ["search_web", "search", { query: "agent client protocol" },
    "websearch", { query: "agent client protocol" }],
  ["search_web", undefined, { Query: "agent client protocol", count: 3 },
    "websearch", { query: "agent client protocol" }],
  ["unnamed", "EXECUTE", { command_line: "pwd", title: "Directory", cwd: "/repo" },
    "shell", { command: "pwd", workdir: "/repo" }],
  ["unnamed", "read", { file_path: "/repo/a", startLine: 1, endLine: 5 },
    "read", { path: "/repo/a", offset: 1, limit: 4 }],
  ["unnamed", "edit", { targetFile: "/repo/a", code_content: "text" },
    "write", { path: "/repo/a", content: "text" }],
  ["unnamed", "edit", { path: "/repo/a", targetContent: "a", replacementContent: "b" },
    "edit", { path: "/repo/a", oldString: "a", newString: "b" }],
  ["unnamed", "search", { pattern: "needle", search_path: "/repo" },
    "grep", { pattern: "needle", path: "/repo" }],
  ["unnamed", "fetch", { URL: "https://example.com" },
    "webfetch", { url: "https://example.com" }],
] as const

for (const [name, kind, raw, toolName, input] of examples) {
  test(`${name} (${kind ?? "no kind"}) maps to ${toolName}`, () => {
    expect(mapNativeTool(name, kind, raw)).toEqual({ toolName, input })
  })
}

test("multi-edit displays only the first chunk when all required fields map", () => {
  const raw = {
    TargetFile: "/repo/a",
    ReplacementChunks: [
      { TargetContent: "a", ReplacementContent: "b" },
      { TargetContent: "c", ReplacementContent: "d" },
    ],
  }
  expect(mapNativeTool("multi_replace_file_content", "edit", raw)).toEqual({
    toolName: "edit", input: { path: "/repo/a", oldString: "a", newString: "b" },
  })
})

test("complete required fields omit raw input even with extra or partial optional fields", () => {
  const command = { command: "pwd", title: "Title", toolSummary: "Summary", extra: 1 }
  expect(mapNativeTool("run_command", "execute", command).input).toEqual({ command: "pwd" })
  expect(mapNativeTool("read_file", "read", { path: "/repo/a", EndLine: 8 }).input).toEqual({ path: "/repo/a" })
  expect(mapNativeTool("write_to_file", "edit", { Path: "/repo/a", CodeContent: "x", extra: 1 }).input).toEqual({ path: "/repo/a", content: "x" })
})

test("missing required fields fall back to acp_<name> with raw input unchanged", () => {
  const command = { WaitMsBeforeAsync: 1_000, toolSummary: "Print directory" }
  const edit = { Path: "/repo/a", Target: "before" }
  const search = { count: 3 }
  const write = { TargetFile: "/repo/a" }
  expect(mapNativeTool("run_command", "execute", command)).toEqual({ toolName: "acp_run_command", input: command })
  expect(mapNativeTool("edit_file", "edit", edit)).toEqual({ toolName: "acp_edit_file", input: edit })
  expect(mapNativeTool("search_web", "search", search)).toEqual({ toolName: "acp_search_web", input: search })
  expect(mapNativeTool("write_to_file", "edit", write)).toEqual({ toolName: "acp_write_to_file", input: write })
})

test("unknown tool preserves original spelling and input identity", () => {
  const raw = ["opaque args"]
  const result = mapNativeTool("Other_Tool", "other", raw)
  expect(result.toolName).toBe("acp_Other_Tool")
  expect(result.input).toBe(raw)
})

test("disabling native tools preserves raw input for name and kind matches", () => {
  process.env.ANTIGRAVITY_ACP_NATIVE_TOOLS = "off"
  const raw = { CommandLine: "pwd" }
  for (const name of ["RUN_COMMAND", "Unknown_Tool"]) {
    const result = mapNativeTool(name, "execute", raw)
    expect(result.toolName).toBe(`acp_${name}`)
    expect(result.input).toBe(raw)
  }
})

test("model switch rewrites agy-hosted calls/results, but not another provider's hosted or relayed OpenCode parts", () => {
  // OpenCode drops provider metadata when another provider replays the history.
  const hosted = { type: "tool-call", providerExecuted: true, name: "web_search", input: {} }
  const relayed = { type: "tool-call", providerExecuted: false, name: "read", input: {} }
  const messages = [{ role: "assistant", content: [
    hosted,
    { type: "tool-call", providerExecuted: true, name: "read", input: {} },
    { type: "tool-result", providerExecuted: true, toolName: "read", result: "ok" },
    { type: "tool-call", providerExecuted: true, name: "acp_old", input: {} },
    relayed,
  ] }]
  sanitizeForNonAcpModel(messages)
  expect(messages[0].content).toEqual([
    hosted,
    { type: "text", text: "[Antigravity tool call `read`: {}]\n[Antigravity tool `read` result: ok]\n[Antigravity tool call `acp_old`: {}]" },
    relayed,
  ])
})
