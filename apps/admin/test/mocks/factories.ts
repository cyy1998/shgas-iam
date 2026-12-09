import { fireEvent, screen, waitFor, within } from "@testing-library/react";

function dialogByTitle(title: string) {
  return screen
    .queryAllByRole("dialog")
    .map((dialog) => within(dialog))
    .find((scope) => scope.queryByText(title, { selector: ".ant-modal-title, .ant-drawer-title" }));
}

export function findModal(title: string) {
  return waitFor(() => {
    const dialog = dialogByTitle(title);
    if (!dialog) throw new Error(`Missing dialog for ${title}`);
    return dialog;
  });
}

export async function confirmModal(title: string, submit: string | RegExp = /^确\s*定$/) {
  const button = await waitFor(() => {
    const confirmation = dialogByTitle(title)?.queryByRole("button", { name: submit });
    if (!confirmation) throw new Error(`Missing confirmation for ${title}`);
    return confirmation;
  });
  fireEvent.click(button);
}

export async function submitModal(scope: ReturnType<typeof within>, submit: string | RegExp = /^确\s*定$/) {
  const button = await waitFor(() => {
    const candidate = scope.getByRole("button", { name: submit });
    if (candidate.classList.contains("ant-btn-loading") || candidate.hasAttribute("disabled")) {
      throw new Error("Submit button is still busy");
    }
    return candidate;
  });
  fireEvent.click(button);
}

export async function selectAntdOption(input: HTMLElement, option: string) {
  fireEvent.mouseDown(input);
  fireEvent.click(
    await screen.findByText(option, {
      selector: ".ant-select-dropdown:not(.ant-select-dropdown-hidden) .ant-select-item-option-content",
    }),
  );
}

export function fillField(input: HTMLElement, value: string) {
  fireEvent.change(input, { target: { value } });
}
