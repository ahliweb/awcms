import { expect, test } from "bun:test";

import { bodyFieldProblem } from "../src/modules/_shared/body-fields";

const FIELDS = { until: "string", temporary: "boolean" } as const;

const problem = (json: string) => bodyFieldProblem(JSON.parse(json), FIELDS);

test.each([
  "{}",
  '{"until":"2027-01-01","temporary":false}',
  '{"until":null,"temporary":null}',
  '{"until":""}'
])("finds nothing wrong with %s", (json) => {
  expect(problem(json)).toBeNull();
});

test.each([
  ['{"until":1798761600000}', "until must be a string."],
  ['{"until":{}}', "until must be a string."],
  ['{"temporary":"true"}', "temporary must be a boolean."],
  ['{"temporary":0}', "temporary must be a boolean."],
  ['{"untill":"2027-01-01"}', "Unknown field: untill."],
  ['{"untill":null}', "Unknown field: untill."],
  // Names that every object has.
  ['{"constructor":"x"}', "Unknown field: constructor."],
  ['{"__proto__":"x"}', "Unknown field: __proto__."]
])("names the field in %s", (json, message) => {
  expect(problem(json)).toBe(message);
});

test.each(["null", "[]", '["until"]', '"until"', "7", "true"])(
  "refuses %s, which is not an object",
  (json) => {
    expect(problem(json)).toBe("Request body must be a JSON object.");
  }
);

test("names every field of the wrong type, but only the first unknown one", () => {
  expect(problem('{"a":1,"until":1,"b":1,"temporary":1}')).toBe(
    "until must be a string. temporary must be a boolean. Unknown field: a."
  );
});
