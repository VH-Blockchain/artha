import { describe, expect, it } from "vitest";
import { ResultKind, enumValues } from "@arb/shared";
import * as dbEnums from "./generated/prisma/enums";
import { dbAddress, fromDbAmount, fromDbUsd, toDbAmount, toDbUsd } from "./money";

describe("money <-> NUMERIC", () => {
  it("round-trips uint256 max and negatives exactly", () => {
    const max = (1n << 256n) - 1n;
    expect(fromDbAmount(toDbAmount(max))).toBe(max);
    expect(fromDbAmount(toDbAmount(-1_100_000_000_000_000n))).toBe(-1_100_000_000_000_000n);
  });
  it("refuses fractional amounts and malformed USD", () => {
    expect(() => fromDbAmount(toDbUsd("1.5"))).toThrow(/not an integer/);
    expect(fromDbUsd(toDbUsd("29.700000000000000001"))).toBe("29.700000000000000001");
    for (const bad of ["1e3", "1.1234567890123456789", "abc", ""]) expect(() => toDbUsd(bad)).toThrow(TypeError);
  });
  it("lowercases addresses and rejects non-addresses", () => {
    expect(dbAddress("0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2")).toBe("0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2");
    expect(() => dbAddress("0x123")).toThrow(TypeError);
  });
});

describe("Prisma enums match @arb/shared", () => {
  it.each(Object.keys(enumValues).filter((k) => k !== "AppEnv"))("%s", (name) => {
    const prismaEnum = (dbEnums as Record<string, Record<string, string> | undefined>)[name];
    expect(prismaEnum, `enum ${name} missing in schema.prisma`).toBeDefined();
    expect(Object.values(prismaEnum!).toSorted()).toEqual(
      [...(enumValues as Record<string, readonly string[]>)[name]!].toSorted(),
    );
  });
  it("keeps REALIZED as a ResultKind", () => expect(dbEnums.ResultKind.REALIZED).toBe(ResultKind.REALIZED));
});
