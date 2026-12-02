/** Node's reporter stream records execution, including skipped/todo cases. No native payloads. */
export default async function* reporter(events) {
  const observations = [];
  for await (const event of events) {
    if (event.type !== "test:pass" && event.type !== "test:fail") continue;
    const { name, skip, todo } = event.data;
    observations.push({ name, outcome: skip || todo ? "excluded" : event.type === "test:pass" ? "passed" : "failed" });
  }
  yield JSON.stringify({ version: 1, observations }) + "\n";
}
