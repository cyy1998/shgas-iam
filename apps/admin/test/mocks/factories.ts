import { fireEvent, screen, within } from "@testing-library/react";

export async function findModal(title: string) {
  const heading = await screen.findByText(title, { selector: ".ant-modal-title, .ant-drawer-title" });
  const dialog = heading.closest<HTMLElement>('[role="dialog"]');
  if (!dialog) throw new Error(`Missing dialog for ${title}`);
  return within(dialog);
}

export async function confirmModal(title: string, submit = /^确\s*定$/) {
  fireEvent.click((await findModal(title)).getByRole("button", { name: submit }));
}

export async function selectAntdOption(input: HTMLElement, option: string) {
  fireEvent.mouseDown(input);
  fireEvent.click(await screen.findByText(option, { selector: ".ant-select-item-option-content" }));
}

export function fillField(input: HTMLElement, value: string) {
  fireEvent.change(input, { target: { value } });
}
