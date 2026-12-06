import { describe, expect, test } from "bun:test"
import { exec } from "node:child_process"
import { readFileSync } from "node:fs"
import { promisify } from "node:util"
import { parseDsnToDsnJson, type DsnPcb } from "dsn-converter"
import {
  applyTraceThicknessToDsn,
  parseNetTraceThicknessOption,
  parseTraceThicknessToDsnUnits,
} from "../lib"

const execAsync = promisify(exec)
const sampleDsn = readFileSync("tests/assets/test-circuit.dsn", "utf8")

describe("trace thickness requirements", () => {
  test("converts mm, um, mil, and inch thicknesses into DSN units", () => {
    expect(parseTraceThicknessToDsnUnits(0.25, "um")).toBeCloseTo(250, 6)
    expect(parseTraceThicknessToDsnUnits("0.3mm", "um")).toBeCloseTo(300, 6)
    expect(parseTraceThicknessToDsnUnits("150um", "um")).toBeCloseTo(150, 6)
    expect(parseTraceThicknessToDsnUnits("10mil", "um")).toBeCloseTo(254, 6)
    expect(parseTraceThicknessToDsnUnits("0.01in", "mm")).toBeCloseTo(0.254, 6)
    expect(parseTraceThicknessToDsnUnits("250um", "mm")).toBeCloseTo(0.25, 6)
    expect(() => parseTraceThicknessToDsnUnits(0, "um")).toThrow()
    expect(() => parseTraceThicknessToDsnUnits(-0.2, "um")).toThrow()
    expect(() => parseTraceThicknessToDsnUnits("abc", "um")).toThrow()
  })

  test("applies default trace thickness to structure and default classes", () => {
    const updatedDsn = applyTraceThicknessToDsn(sampleDsn, {
      defaultTraceThickness: "0.35mm",
    })
    const parsed = parseDsnToDsnJson(updatedDsn) as DsnPcb
    expect(parsed.structure.rule.width).toBeCloseTo(350, 6)
    expect(parsed.network.classes[0]?.rule.width).toBeCloseTo(350, 6)
  })

  test("splits per-net trace thickness overrides into dedicated DSN classes", () => {
    const updatedDsn = applyTraceThicknessToDsn(sampleDsn, {
      defaultTraceThickness: 0.15,
      netTraceThickness: {
        "Net-(R1-Pad1)": "0.5mm",
      },
    })
    const parsed = parseDsnToDsnJson(updatedDsn) as DsnPcb

    expect(parsed.structure.rule.width).toBeCloseTo(150, 6)

    const defaultClass = parsed.network.classes.find(
      (cls) => cls.name === "kicad_default",
    )
    expect(defaultClass).toBeDefined()
    expect(defaultClass?.rule.width).toBeCloseTo(150, 6)
    expect(defaultClass?.net_names).not.toContain("Net-(R1-Pad1)")
    expect(defaultClass?.net_names).toContain("unconnected-(C1-Pad2)")
    expect(defaultClass?.net_names).toContain("unconnected-(R1-Pad2)")

    const overrideClass = parsed.network.classes.find((cls) =>
      cls.net_names.includes("Net-(R1-Pad1)"),
    )
    expect(overrideClass).toBeDefined()
    expect(overrideClass?.rule.width).toBeCloseTo(500, 6)
    expect(overrideClass?.circuit.use_via).toBe("Via[0-1]_600:300_um")
    expect(overrideClass?.rule.clearances.length).toBe(1)
    expect(overrideClass?.rule.clearances[0]?.value).toBe(200)
  })

  test("groups nets sharing the same per-net trace thickness and ignores unknown nets safely", () => {
    const updatedDsn = applyTraceThicknessToDsn(sampleDsn, {
      netTraceThickness: {
        "Net-(R1-Pad1)": "0.4mm",
        "unconnected-(C1-Pad2)": "400um",
        "nonexistent-net": "0.8mm",
      },
    })
    const parsed = parseDsnToDsnJson(updatedDsn) as DsnPcb

    const overrideClasses = parsed.network.classes.filter(
      (cls) => cls.name !== "kicad_default",
    )
    expect(overrideClasses.length).toBe(1)
    expect(overrideClasses[0]?.rule.width).toBeCloseTo(400, 6)
    expect(overrideClasses[0]?.net_names.sort()).toEqual([
      "Net-(R1-Pad1)",
      "unconnected-(C1-Pad2)",
    ])
  })

  test("parses CLI --net-trace-thickness key=value pairs", () => {
    expect(
      parseNetTraceThicknessOption(["Net-(R1-Pad1)=0.5mm", "VCC=20mil"]),
    ).toEqual({
      "Net-(R1-Pad1)": "0.5mm",
      VCC: "20mil",
    })
    expect(() => parseNetTraceThicknessOption(["invalid-entry"])).toThrow()
  })

  test("exposes trace thickness flags on job upload CLI help", async () => {
    const { stdout } = await execAsync("bun ./cli.ts job upload --help")
    expect(stdout).toContain("--trace-thickness")
    expect(stdout).toContain("--net-trace-thickness")
  })
})
