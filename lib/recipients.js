function recipientList(value) {
  return [...new Set(
    String(value || "")
      .split(/[,;\n]/)
      .map((item) => item.trim())
      .filter(Boolean),
  )];
}

module.exports = { recipientList };
