// A desktop attached through a read fallback still lacks a validated package.
export function readOnly(row) {
  return !row?.code && Array.isArray(row?.capabilities) && row.capabilities.length === 1 && row.capabilities[0] === "read";
}

// The live interface check is for a build without a usable package: none at all, one that
// only reads, one made from adapter files that a bridge update has since replaced, or one whose
// check a bridge update has since extended.
export function needsInterfaceCheck(row) {
  return row?.code === "BUILD_UNSUPPORTED" || readOnly(row) || (!row?.code && (row?.outdatedAdapter === true || row?.outdatedCheck === true));
}

// Attached through a borrowed or replaced adapter: a fuller package for this build is still welcome.
export function provisional(row) {
  return readOnly(row) || (!row?.code && row?.outdatedAdapter === true) || (!row?.code && row?.evidenceStage === "interface-verified");
}

// Only unsupported bytes trigger background work. Busy, revoked, absent or
// ambiguous processes are never interpreted as a new desktop version.
export function unknownPair(apps) {
  const names = ["codex", "claude"];
  if (
    names.some(
      (name) =>
        !apps[name]?.runningBuild?.hashes ||
        (apps[name].code && apps[name].code !== "BUILD_UNSUPPORTED"),
    )
  )
    return null;
  const unknown = names.filter(
    (name) => apps[name].code === "BUILD_UNSUPPORTED" || readOnly(apps[name]),
  );
  if (!unknown.length) return null;
  const key = names
    .map((name) =>
      Object.entries(apps[name].runningBuild.hashes)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([k, v]) => k + "=" + v)
        .join(","),
    )
    .join("|");
  return { key, unknown };
}
