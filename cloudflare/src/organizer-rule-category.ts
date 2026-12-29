/** Display/rule categories are separate from the original gameplay identity.
 * Keep the latter in series keys and evidence so unrelated plays never merge. */
export const OTHER_IDENTIFIED_GAMEPLAYS = ['前后肖', '号码段', '生肖号码组合'] as const;

export function isOtherIdentifiedGameplay(gameplay: string): boolean {
  return (OTHER_IDENTIFIED_GAMEPLAYS as readonly string[]).includes(gameplay);
}

export function organizerRuleCategory(gameplay: string): string {
  return isOtherIdentifiedGameplay(gameplay) ? '其他' : gameplay;
}

/** A name or a legacy catalog entry alone does not prove a number conversion. */
export function hasSupportedOrganizerConversion(gameplay: string): boolean {
  return gameplay !== '其他' && !isOtherIdentifiedGameplay(gameplay);
}
