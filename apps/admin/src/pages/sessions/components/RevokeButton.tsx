import { Button, Tooltip } from "antd";

type RevokeButtonProps = {
  protectedSession?: boolean;
  hasUnfinished: boolean;
  targetIssue?: string;
  canRevoke: boolean;
  isRevoking: boolean;
  children: string;
  loading: boolean;
  onClick: () => void;
};

function getRevokeDisabledReason({
  protectedSession,
  hasUnfinished,
  targetIssue,
  canRevoke,
  isRevoking,
}: RevokeButtonProps) {
  if (protectedSession) return "当前管理会话受保护";
  if (hasUnfinished) return "存在未完成撤销批次，请先处理顶部原批次";
  if (targetIssue) return targetIssue;
  if (!canRevoke) return "当前无会话下线权限";
  if (isRevoking) return "正在下线会话，请等待当前操作完成";
}

export default function RevokeButton(props: RevokeButtonProps) {
  const { children, loading, onClick } = props;
  const disabledReason = getRevokeDisabledReason(props);
  return (
    <Tooltip title={disabledReason}>
      <span>
        <Button
          type="link"
          size="small"
          style={{ paddingInline: 0, fontWeight: 500 }}
          danger
          disabled={Boolean(disabledReason)}
          loading={loading}
          onClick={onClick}
        >
          {children}
        </Button>
      </span>
    </Tooltip>
  );
}
