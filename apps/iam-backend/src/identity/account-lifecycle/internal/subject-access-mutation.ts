import { AdminMutationCommittedError } from "@backend/directory/admin/mutation";
import type { SubjectAccessLifecycleRunInput } from "@backend/identity/subject-access/lifecycle";

/** Preserve rollback error identity until the source UoW confirms commit. */
export async function runAdminSubjectAccessMutation<T>(
  lifecycle: { run: <Result>(input: SubjectAccessLifecycleRunInput<Result>) => Promise<Result> },
  input: SubjectAccessLifecycleRunInput<T>,
): Promise<T> {
  let committed = false;
  try {
    return await lifecycle.run({
      ...input,
      mutate: async (receipt) => {
        const result = await input.mutate(receipt);
        committed = true;
        return result;
      },
    });
  } catch (error) {
    if (committed) throw new AdminMutationCommittedError();
    throw error;
  }
}
