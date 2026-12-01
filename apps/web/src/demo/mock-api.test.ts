import { expect, it } from "vitest";
import { createDemoFetch, demoCredential } from "./mock-api";

it("ties summary citations to the same source timeline and isolates demo mutations", async () => {
  const demo = createDemoFetch();
  const otherDemo = createDemoFetch();
  const headers = { Authorization: "Bearer " + demoCredential.token };
  const resource = "/v1/resources/demo-research";

  const detail = await (await demo(resource, { headers })).json();
  const { summaries: [item] } = await (await demo(resource + "/summaries", { headers })).json();
  const { summary } = await (await demo("/v1/summaries/" + item.id, { headers })).json();
  const { quote, segmentRef } = summary.citations[2];
  const session = detail.sessions.find((entry: { id: string }) => entry.id === segmentRef.sessionId);
  const timeline = await (await demo("/v1/sessions/" + session.id + "/transcript", { headers })).json();

  expect(detail.sessions).toHaveLength(2);
  expect(timeline.sourceId).toBe(detail.sources[0].id);
  expect(timeline.records).toContainEqual(expect.objectContaining({
    startMs: segmentRef.startMs, endMs: segmentRef.endMs, text: quote,
  }));
  expect((await demo(resource, { method: "DELETE", headers })).status).toBe(200);
  expect((await demo(resource, { headers })).status).toBe(404);
  expect((await otherDemo(resource, { headers })).status).toBe(200);
});
