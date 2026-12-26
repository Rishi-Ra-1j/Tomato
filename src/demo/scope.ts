export const demoDomainSuffix = '.demo.invalid';
export const demoSessionSeconds = 30 * 60;

export function demoDomain(email: string) {
  return email.endsWith(demoDomainSuffix) ? email.slice(email.indexOf('@') + 1) : null;
}
