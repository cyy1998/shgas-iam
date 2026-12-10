import { message } from "antd";

export async function refreshAfterMutation(refresh: () => Promise<void> | void) {
  try {
    await refresh();
  } catch {
    message.warning("操作已完成，但详情刷新失败");
  }
}
