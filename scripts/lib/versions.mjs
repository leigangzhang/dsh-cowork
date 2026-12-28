/**
 * DSH host versions shared by the E2E manifest and the evidence host matrix.
 *
 * The manifest admits one major.minor line and optional exact versions.
 * A supported version outside the tested list runs with a warning.
 */

/** Split `x.y.z[-pre...]` into its numeric fields and prerelease identifiers. */
export function parseHostVersion(value) {
  const match = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/.exec(String(value).trim())
  if (match === null) return null
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    prerelease: match[4] === undefined ? [] : match[4].split('.'),
    text: String(value).trim(),
  }
}

/**
 * Decide whether one `dsh --version` value is acceptable for this manifest.
 *
 * @param {{tested: string[], compatibleMajorMinor: string, compatibleVersions?: string[]}} host Manifest host block.
 * @param {string} version Output of `dsh --version`.
 * @returns {{supported: boolean, tested: boolean, reason: string}}
 */
export function hostSupport(host, version) {
  const parsed = parseHostVersion(version)
  if (parsed === null) return { supported: false, tested: false, reason: `unparseable DSH version "${version}"` }
  const [major, minor] = String(host.compatibleMajorMinor).split('.')
  const sameLine = parsed.major === Number(major) && parsed.minor === Number(minor)
  const { compatibleVersions: exactVersions = [] } = host
  if (!Array.isArray(exactVersions)) {
    return { supported: false, tested: false, reason: 'manifest.host.compatibleVersions must be an array' }
  }
  if (!sameLine && !exactVersions.includes(parsed.text)) {
    const allowed = [`${host.compatibleMajorMinor}.x`, ...exactVersions].join(', ')
    return {
      supported: false,
      tested: false,
      reason: `DSH ${version} is outside ${allowed} (manifest tested: ${host.tested.join(', ')})`,
    }
  }
  const tested = host.tested.includes(parsed.text)
  return {
    supported: true,
    tested,
    reason: tested ? `DSH ${parsed.text} is the tested host` : `DSH ${parsed.text} is supported but not tested`,
  }
}
