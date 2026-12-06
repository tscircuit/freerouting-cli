import {
  type Class,
  type DsnPcb,
  parseDsnToDsnJson,
  stringifyDsnJson,
} from "dsn-converter"

export interface TraceThicknessRequirement {
  /** Default trace width in mm (or unit string like "0.25mm", "250um", "10mil") */
  defaultTraceThickness?: number | string
  /** Per-net trace width overrides keyed by net name (in mm or unit string) */
  netTraceThickness?: Record<string, number | string>
}

const MM_PER_UNIT: Record<string, number> = {
  mm: 1,
  um: 0.001,
  mil: 0.0254,
  in: 25.4,
  inch: 25.4,
}

function normalizeUnit(unit: string): string {
  const normalized = unit.trim().toLowerCase()
  if (normalized === "µm" || normalized === "μm") return "um"
  return normalized
}

function parseThicknessToMm(thickness: number | string): number {
  if (typeof thickness === "number") {
    if (!Number.isFinite(thickness) || thickness <= 0) {
      throw new Error(
        `Invalid trace thickness "${thickness}": must be a positive finite number`,
      )
    }
    return thickness
  }

  const trimmed = thickness.trim()
  const match = trimmed.match(/^([+-]?(?:\d+\.?\d*|\.\d+))\s*([a-zA-Zµμ]*)$/)
  if (!match) {
    throw new Error(`Invalid trace thickness format: "${thickness}"`)
  }

  const value = Number.parseFloat(match[1]!)
  const unit = normalizeUnit(match[2] || "mm")
  const factor = MM_PER_UNIT[unit]
  if (!factor) {
    throw new Error(
      `Unsupported trace thickness unit "${unit}" in "${thickness}"`,
    )
  }
  if (!Number.isFinite(value) || value <= 0) {
    throw new Error(
      `Invalid trace thickness "${thickness}": must be greater than zero`,
    )
  }

  return value * factor
}

/**
 * Convert a trace thickness value (mm number or unit string such as "0.25mm",
 * "250um", "10mil", "0.01in") into the coordinate unit of a Specctra DSN file.
 */
export function parseTraceThicknessToDsnUnits(
  thickness: number | string,
  dsnUnit: string,
): number {
  const mm = parseThicknessToMm(thickness)
  const targetUnit = normalizeUnit(dsnUnit || "um")
  const targetFactor = MM_PER_UNIT[targetUnit]
  if (!targetFactor) {
    throw new Error(`Unsupported DSN unit: "${dsnUnit}"`)
  }
  return Number((mm / targetFactor).toFixed(6))
}

/**
 * Parse repeatable CLI `--net-trace-thickness <net>=<thickness>` entries.
 */
export function parseNetTraceThicknessOption(
  entries: string[],
): Record<string, string> {
  const result: Record<string, string> = {}
  for (const entry of entries) {
    const eqIdx = entry.lastIndexOf("=")
    if (eqIdx <= 0 || eqIdx === entry.length - 1) {
      throw new Error(
        `Invalid --net-trace-thickness entry "${entry}": expected "<netName>=<thickness>"`,
      )
    }
    const netName = entry.slice(0, eqIdx).trim()
    const thickness = entry.slice(eqIdx + 1).trim()
    if (!netName || !thickness) {
      throw new Error(
        `Invalid --net-trace-thickness entry "${entry}": expected "<netName>=<thickness>"`,
      )
    }
    result[netName] = thickness
  }
  return result
}

function makeOverrideClassName(
  widthInDsnUnits: number,
  dsnUnit: string,
  existingNames: Set<string>,
): string {
  const base = `trace_width_${String(widthInDsnUnits).replace(/\./g, "_")}_${normalizeUnit(dsnUnit)}`
  let candidate = base
  let suffix = 1
  while (existingNames.has(candidate)) {
    candidate = `${base}_${suffix++}`
  }
  existingNames.add(candidate)
  return candidate
}

/**
 * Apply default and/or per-net trace thickness requirements to a Specctra DSN
 * PCB string so Freerouting enforces those trace widths during routing.
 */
export function applyTraceThicknessToDsn(
  dsnString: string,
  requirements: TraceThicknessRequirement,
): string {
  const hasDefault = requirements.defaultTraceThickness !== undefined
  const netEntries = Object.entries(requirements.netTraceThickness ?? {})
  if (!hasDefault && netEntries.length === 0) {
    return dsnString
  }

  const parsed = parseDsnToDsnJson(dsnString)
  if (!("is_dsn_pcb" in parsed) || !parsed.is_dsn_pcb) {
    throw new Error("Expected a Specctra DSN PCB file")
  }
  const dsnPcb: DsnPcb = parsed
  const dsnUnit = dsnPcb.unit || dsnPcb.resolution?.unit || "um"

  if (hasDefault) {
    const defaultWidth = parseTraceThicknessToDsnUnits(
      requirements.defaultTraceThickness!,
      dsnUnit,
    )
    dsnPcb.structure.rule.width = defaultWidth
    for (const cls of dsnPcb.network.classes) {
      cls.rule.width = defaultWidth
    }
  }

  if (netEntries.length > 0) {
    const knownNets = new Set(dsnPcb.network.nets.map((n) => n.name))
    const resolvedOverrides = new Map<string, number>()

    for (const [netName, thickness] of netEntries) {
      const width = parseTraceThicknessToDsnUnits(thickness, dsnUnit)
      if (knownNets.has(netName)) {
        resolvedOverrides.set(netName, width)
      }
    }

    if (resolvedOverrides.size > 0) {
      // Track each overridden net's original class template (via + clearances)
      const netTemplateClass = new Map<string, Class>()
      for (const cls of dsnPcb.network.classes) {
        const remaining: string[] = []
        for (const netName of cls.net_names) {
          if (resolvedOverrides.has(netName)) {
            if (!netTemplateClass.has(netName)) {
              netTemplateClass.set(netName, cls)
            }
          } else {
            remaining.push(netName)
          }
        }
        cls.net_names = remaining
      }

      // Group nets sharing the same width, via, and clearance template
      const grouped = new Map<
        string,
        { width: number; template: Class | undefined; nets: string[] }
      >()
      for (const [netName, width] of resolvedOverrides.entries()) {
        const template =
          netTemplateClass.get(netName) ?? dsnPcb.network.classes[0]
        const templateKey = `${width}|${template?.circuit.use_via ?? dsnPcb.structure.via}|${JSON.stringify(template?.rule.clearances ?? dsnPcb.structure.rule.clearances)}`
        let bucket = grouped.get(templateKey)
        if (!bucket) {
          bucket = { width, template, nets: [] }
          grouped.set(templateKey, bucket)
        }
        bucket.nets.push(netName)
      }

      const existingClassNames = new Set(
        dsnPcb.network.classes.map((cls) => cls.name),
      )

      for (const { width, template, nets } of grouped.values()) {
        const useVia = template?.circuit.use_via ?? dsnPcb.structure.via
        const clearances: DsnPcb["network"]["classes"][number]["rule"]["clearances"] =
          (template?.rule.clearances ?? dsnPcb.structure.rule.clearances).map(
            (c) =>
              c.type !== undefined
                ? { value: c.value, type: c.type }
                : ({ value: c.value } as { type: any; value: number }),
          )

        dsnPcb.network.classes.push({
          name: makeOverrideClassName(width, dsnUnit, existingClassNames),
          description: "",
          net_names: nets,
          circuit: { use_via: useVia },
          rule: {
            width,
            clearances,
          },
        })
      }
    }
  }

  return stringifyDsnJson(dsnPcb)
}
