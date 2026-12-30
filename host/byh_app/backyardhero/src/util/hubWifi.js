// Match the Omni's byte limits. Preserve spaces in both fields as entered.
export function validNetworkName(name) {
  return typeof name === "string" && name.trim() !== "" &&
    !/[\x00-\x1f\x7f\ud800-\udfff]/u.test(name) &&
    new TextEncoder().encode(name).length <= 32;
}

export function validHubPassword(password) {
  return typeof password === "string" && /^[\x20-\x7e]{8,63}$/.test(password);
}

export function wifiChanges(storedName, name, password) {
  const changes = {};
  if (name !== storedName) changes.ssid = name;
  if (password !== "") changes.pass = password;
  return changes;
}
