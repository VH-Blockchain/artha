import { describe, expect, it } from "vitest";
import { toCsv } from "./csv";

describe("CSV export", () => {
  it("quotes and neutralizes formulas, keeps negative numbers", () => {
    expect(
      toCsv(
        ["a", "b"],
        [
          ["x,y", 'he said "hi"'],
          ["=HYPERLINK(1)", "-1.5"],
          [null, 3],
        ],
      ),
    ).toBe('a,b\r\n"x,y","he said ""hi"""\r\n\'=HYPERLINK(1),-1.5\r\n,3');
  });
});
