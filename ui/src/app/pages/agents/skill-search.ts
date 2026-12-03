import { TaskSkill } from '../../core/api/development.api';

export const SKILLS_PER_PAGE = 12;

/** Match each word anywhere in the skill metadata, including its set's display name. */
export function matchingSkills(skills: readonly TaskSkill[], query: string): readonly TaskSkill[] {
  const words = query.trim().toLowerCase().split(/\s+/);
  if (!words[0]) return skills;
  return skills.filter(skill => {
    const text = [skill.name, skill.id, skill.provider, skill.description].join(' ').toLowerCase();
    return words.every(word => text.includes(word));
  });
}
