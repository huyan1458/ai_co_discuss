/** Build group checkboxes and the install list from the same visible, eligible rows. */
export function official_skill_selection(catalog, search, selected, eligible) {
  const query = search.trim().toLowerCase();
  const groups = new Map();
  const picked = [];
  for (const skill of catalog) {
    if (![skill.name, skill.label, skill.description].some(value => value.toLowerCase().includes(query))) continue;
    if (!groups.has(skill.group)) groups.set(skill.group, { key: skill.group, label: skill.group_label, skills: [], choices: [], count: 0 });
    const group = groups.get(skill.group);
    group.skills.push(skill);
    if (!eligible(skill)) continue;
    group.choices.push(skill);
    if (selected.has(skill.name)) {
      group.count += 1;
      picked.push(skill);
    }
  }
  return {
    picked,
    groups: [...groups.values()].map(group => ({
      ...group, all: group.count > 0 && group.count === group.choices.length,
      partial: group.count > 0 && group.count < group.choices.length,
    })),
  };
}
