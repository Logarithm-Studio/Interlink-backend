type ToolkitLabel = (slug: string) => string;

const words = (value: string): string => ` ${value.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim()} `;

/** Connected apps the user named, by slug or by the name shown in the app. */
export function mentionedToolkits(connected: string[], message: string, label: ToolkitLabel = (slug) => slug): string[] {
  const text = words(message);
  return [...new Set(connected)].filter((slug) => text.includes(words(slug)) || text.includes(words(label(slug))));
}

/** Mentioned connected apps get first access to the bounded agent tool budget. */
export function orderConnectedToolkits(connected: string[], preferred: string[], message: string, label?: ToolkitLabel): string[] {
  const priority = [...new Set([...mentionedToolkits(connected, message, label), ...preferred])];
  return [...new Set(connected)].sort((a, b) => {
    const rank = (slug: string) => { const index = priority.indexOf(slug); return index < 0 ? priority.length : index; };
    return rank(a) - rank(b);
  });
}

/**
 * Split the tool budget between connected apps. The first `complete` groups, the apps the user
 * named, are kept whole. The rest take turns, so no app loses its best actions just because
 * its name comes late in the alphabet.
 */
export function shareToolBudget<T>(groups: T[][], max: number, complete = 0): T[] {
  const chosen = groups.slice(0, complete).flat().slice(0, max);
  const rest = groups.slice(complete);
  for (let turn = 0; chosen.length < max && rest.some((group) => turn < group.length); turn++) {
    for (const group of rest) if (turn < group.length && chosen.length < max) chosen.push(group[turn]);
  }
  return chosen;
}
