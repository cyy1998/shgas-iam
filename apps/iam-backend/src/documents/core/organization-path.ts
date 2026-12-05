export function isOrganizationPathNodeInOrder(
  node: { level: number; parentId: number },
  depth: number,
  index: number,
  pathLength: number,
  previousId: number | undefined,
) {
  return node.level === index + 1 && depth === pathLength - index - 1 && node.parentId === (previousId ?? -1);
}
