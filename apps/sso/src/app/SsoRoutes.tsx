import { APPLICATION_ACCESS_DENIED_ROUTE } from "@iam/contracts-auth";
import { lazy, Suspense } from "react";
import { Navigate, Route, Routes } from "react-router";

const LoginPage = lazy(() => import("@sso/pages/login"));
const ResetPasswordPage = lazy(() => import("@sso/pages/reset-password"));
const UserInfoPage = lazy(() => import("@sso/pages/user-info"));
const SystemMaintenancePage = lazy(() => import("@sso/pages/system-maintenance"));
const ApplicationAccessDeniedPage = lazy(() => import("@sso/pages/application-access-denied"));

export function SsoRoutes() {
  return (
    <Suspense fallback={null}>
      <Routes>
        <Route path={APPLICATION_ACCESS_DENIED_ROUTE} element={<ApplicationAccessDeniedPage />} />
        <Route index element={<Navigate to="/login" replace />} />
        <Route path="/login" element={<LoginPage />} />
        <Route path="/reset-password" element={<ResetPasswordPage />} />
        <Route path="/userInfo" element={<UserInfoPage />} />
        <Route path="/systemMaintenance" element={<SystemMaintenancePage />} />
      </Routes>
    </Suspense>
  );
}
