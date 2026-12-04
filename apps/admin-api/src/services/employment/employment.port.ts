export interface AdminEmploymentEffectiveRoleResolverPort {
  resolveEffectiveRoles: (input: { employmentIds: readonly number[] }) => Promise<
    ReadonlyMap<
      number,
      readonly {
        id: number;
        roleCode: string;
      }[]
    >
  >;
}
