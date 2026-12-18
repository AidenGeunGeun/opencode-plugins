import { expect, test } from "bun:test"
import { anthropic } from "../sources"

test("reads the 5h and 7d Anthropic windows and skips missing ones", async () => {
  const requests: Request[] = []
  const fetcher = (async (url: string, init: RequestInit) => {
    requests.push(new Request(url, init))
    return Response.json({
      five_hour: { utilization: 28, resets_at: "2026-10-30T09:00:00Z" },
      seven_day: { utilization: 54.5, resets_at: "2026-11-02T00:00:00Z" },
      seven_day_opus: null,
    })
  }) as typeof fetch

  expect(await anthropic("token", fetcher)).toEqual([
    { label: "5h", usedPercent: 28, resetsAt: Date.parse("2026-10-30T09:00:00Z") / 1000 },
    { label: "7d", usedPercent: 54.5, resetsAt: Date.parse("2026-11-02T00:00:00Z") / 1000 },
  ])
  expect(requests[0].headers.get("authorization")).toBe("Bearer token")
  expect(requests[0].headers.get("anthropic-beta")).toBe("oauth-2025-04-20")
})

test("rejects a failed Anthropic usage request", async () => {
  const fetcher = (async () => new Response("no", { status: 401 })) as unknown as typeof fetch
  await expect(anthropic("token", fetcher)).rejects.toThrow("401")
})
