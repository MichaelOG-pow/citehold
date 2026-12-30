export const DOC = { kind: "wikipedia", title: "Example Bridge", url: "https://example.org/bridge",
  text: "The Example Bridge is a suspension bridge in Springfield that opened to traffic in 1937. Its main span is 1,280 metres long.\nThe bridge was designed by the engineer Dana Whitfield over four years of construction." };

export const fakeTools = {
  search: async (_k: string, _q: string) => [DOC],
  fetchPage: async () => { throw new Error("no web in tests"); },
  webSearch: async () => [],
};

export function fakeModel(role: string, input: string): any {
  if (role === "planner") return { subquestions: [{ question: "When did the Example Bridge open?", queries: ["Example Bridge"], sources: ["wikipedia"] }, { question: "Who designed it?", queries: ["Example Bridge designer"], sources: ["wikipedia"] }], urls: [] };
  if (role === "researcher") return { claims: [
    { text: "The Example Bridge opened to traffic in 1937.", source: "S1" },
    { text: "The Example Bridge was designed by John Smith.", source: "S1" },
    { text: "The Example Bridge cost 90 million dollars.", source: "S1" },
    { text: "The Example Bridge is in Ohio.", source: "S1" },
    { text: "The main span of the Example Bridge is 1,500 metres long.", source: "S1" },
  ], gaps: [], followup: [] };
  if (role === "naive") return { answer: "It opened in 1940.", source: "https://example.org" };
  if (input.includes('Use only "supported"')) return { verdicts: [{ id: "C2", verdict: "supported", source: "S1", quote: "The bridge was designed by the engineer Dana Whitfield", reason: "Stated." }] };
  return { verdicts: [
    { id: "C1", verdict: "supported", source: "S1", quote: "The Example Bridge is a suspension bridge in Springfield that opened to traffic in 1937.", reason: "Stated." },
    { id: "C2", verdict: "partial", source: "S1", quote: "The bridge was designed by the engineer Dana Whitfield", rewrite: "The Example Bridge was designed by Dana Whitfield.", reason: "Wrong designer." },
    { id: "C3", verdict: "supported", source: "S1", quote: "Construction of the bridge cost 90 million dollars.", reason: "Invented quote." },
    { id: "C4", verdict: "unsupported", source: "S1", quote: "", reason: "Ohio is not mentioned." },
    { id: "C5", verdict: "supported", source: "S1", quote: "Its main span is 1,280 metres long.", reason: "Wrong number." },
  ] };
}
