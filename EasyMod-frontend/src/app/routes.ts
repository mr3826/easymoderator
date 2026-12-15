import { lazy, createElement, Suspense, type ComponentType, type LazyExoticComponent } from "react";
import { createBrowserRouter, redirect } from "react-router-dom";
import { authService } from "./lib/auth";
import { hasSeparateProductOrigins, isMarketingSurface } from "./lib/config";
import { getSignupSuccessPath } from "./lib/signupIntent";
import { readStoredLanguage } from "@/i18n/language";
// D-A3-7: AdminRoute import retired with the /team/users route (no /api/users
// backend mount); PlatformAdminRoute (operations panel) is unaffected.
import { PlatformAdminRoute } from "@/shared/components/guards/PlatformAdminRoute";
import PageLoader from "./components/PageLoader";

const DashboardLayout = lazy(() => import("./components/DashboardLayout"));
const Dashboard = lazy(() => import("./components/Dashboard"));
const UnifiedInbox = lazy(() => import("./components/UnifiedInbox"));
const OAuthCallbackPage = lazy(() => import("./components/OAuthCallbackPage"));
const Products = lazy(() => import("./components/Products"));
const Orders = lazy(() => import("./components/Orders"));
const AuditLogs = lazy(() => import("./components/AuditLogs"));
const AddProduct = lazy(() => import("./components/AddProduct"));
const ProductDetails = lazy(() => import("./components/ProductDetails"));
const Customers = lazy(() => import("./components/Customers"));
const CustomerDetailPage = lazy(() => import("./components/customers/CustomerDetailPage"));
const Categories = lazy(() => import("./components/Categories"));
const CategoryDetails = lazy(() => import("./components/CategoryDetails"));
const SubcategoryDetails = lazy(() => import("./components/SubcategoryDetails"));
const ManageShop = lazy(() => import("./components/ManageShop"));
const SettingsHub = lazy(() => import("./components/SettingsHub"));
const ChannelsOverview = lazy(() => import("./components/channels/ChannelsOverview"));
const ChannelDetail = lazy(() => import("./components/channels/ChannelDetail"));
const BusinessAutomationDefaults = lazy(() => import("./components/BusinessAutomationDefaults"));
const DeliverySettings = lazy(() => import("./components/DeliverySettings"));
// Payment Settings redesign (contract 00_PAYMENT_DATA_CONTRACT.md): the two-tab
// workspace replaces the legacy single-page PaymentSettings.tsx at the SAME URL
// (nav + SettingsHub tile unchanged). The legacy component stays on disk for its
// own unit pins only; nothing mounts it.
const PaymentWorkspace = lazy(() => import("./components/payment-settings/PaymentWorkspace"));
const NotificationSettings = lazy(() => import("./components/NotificationSettings"));
const BusinessFaqWorkspace = lazy(() => import("./components/business-faq/BusinessFaqWorkspace"));
const SignIn = lazy(() => import("./components/SignIn"));
const Signup = lazy(() => import("./components/Signup"));
const ForgotPassword = lazy(() => import("./components/ForgotPassword"));
const ResetPassword = lazy(() => import("./components/ResetPassword"));
const TwoFactorVerify = lazy(() => import("./components/TwoFactorVerify"));
const RouteError = lazy(() => import("./components/RouteError"));
const Subscription = lazy(() => import("./components/Subscription"));
// The Add-ons hub and both pilot workspaces are deliberately not imported: the
// feature is hidden from the merchant app (founder decision 2026-11-17). The
// components and their tests stay in the repo so it can be re-exposed later.
// StorefrontBuyer is the PUBLIC buyer surface and stays routed at /store/:slug.
// StorefrontReceiptPage is the token-authorized public receipt view (Commerce OS
// Stage I); StorefrontManager is the merchant management workspace, surfaced
// under Settings after the add-ons hub retirement (Commerce OS Stage C).
const StorefrontBuyer = lazy(() => import("./components/storefront/StorefrontBuyer"));
const StorefrontReceiptPage = lazy(() => import("./components/storefront/StorefrontReceiptPage"));
const StorefrontManager = lazy(() => import("./components/storefront/StorefrontManager"));
const PrivacyPolicy = lazy(() => import("./components/PrivacyPolicy"));
const TermsOfService = lazy(() => import("./components/TermsOfService"));
const DataDeletion = lazy(() => import("./components/DataDeletion"));
const LandingPage = lazy(() => import("./components/LandingPage"));
const Pricing = lazy(() => import("./components/Pricing"));
// UsersPage is deliberately not imported: the Team users workspace is hidden
// from the merchant shell (D-A3-7, A0 reversible retirement decision pending
// founder review — /api/users has no backend mount). The components and their
// tests stay in the repo so real staff management can be wired later without a
// rewrite, matching the Add-ons retirement convention (routes.ts /addons).

// Phase 1 — EasyModerator operations admin panel (platform-admin only)
const AdminLayout = lazy(() => import("./components/admin/AdminLayout"));
const AdminDashboard = lazy(() => import("./components/admin/AdminDashboard"));
const AdminShops = lazy(() => import("./components/admin/AdminShops"));
const AdminShopDetail = lazy(() => import("./components/admin/AdminShopDetail"));
const AdminAuditLogs = lazy(() => import("./components/admin/AdminAuditLogs"));

const NotFound = lazy(() => import("./components/NotFound"));

// Loader function to check authentication
async function protectedLoader() {
	await authService.ensureInitialized();
	if (!authService.isAuthenticated()) {
		return redirect("/signin");
	}
	return null;
}

async function publicLoader() {
	await authService.ensureInitialized();
	if (authService.isAuthenticated()) {
		return redirect("/dashboard");
	}
	return null;
}

async function signupLoader({ request }: { request: Request }) {
	await authService.ensureInitialized();
	if (!authService.isAuthenticated()) return null;

	return redirect(getSignupSuccessPath(new URL(request.url).searchParams, readStoredLanguage() ?? "bn"));
}

async function rootLoader() {
	// A single localhost origin still serves the marketing homepage during
	// development. In production, the app hostname owns `/`, so authenticated
	// merchants go straight to the dashboard and everyone else goes to sign-in.
	if (!hasSeparateProductOrigins() || isMarketingSurface()) return null;
	await authService.ensureInitialized();
	return redirect(authService.isAuthenticated() ? "/dashboard" : "/signin");
}

function legacyAppPathLoader({ request }: { request: Request }) {
	const url = new URL(request.url);
	const cleanPath = url.pathname === "/app"
		? "/dashboard"
		: url.pathname === "/app/admin/users"
			? "/team/users"
			: url.pathname.replace(/^\/app(?=\/)/, "");
	return redirect(`${cleanPath}${url.search}`);
}

type RoutableComponent<P extends object = Record<string, never>> =
	ComponentType<P> | LazyExoticComponent<ComponentType<P>>;

const withSuspense = <P extends object>(Component: RoutableComponent<P>) => (props: P) =>
	createElement(
		Suspense,
		{ fallback: createElement(PageLoader) },
		createElement(Component as ComponentType<P>, props)
	);

export const router = createBrowserRouter([
	{
		path: "/signin",
		Component: withSuspense(SignIn),
		loader: publicLoader,
		errorElement: createElement(RouteError),
	},
	{
		// No publicLoader guard — the user arrives here mid-login (not yet authenticated).
		// The component itself guards against direct navigation by checking pendingTwoFactor.
		path: "/2fa-verify",
		Component: withSuspense(TwoFactorVerify),
		errorElement: createElement(RouteError),
	},
	{
		path: "/forgot-password",
		Component: withSuspense(ForgotPassword),
		loader: publicLoader,
		errorElement: createElement(RouteError),
	},
	{
		path: "/reset-password",
		Component: withSuspense(ResetPassword),
		loader: publicLoader,
		errorElement: createElement(RouteError),
	},
	{
		path: "/privacy-policy",
		Component: withSuspense(PrivacyPolicy),
		errorElement: createElement(RouteError),
	},
	{
		path: "/terms",
		Component: withSuspense(TermsOfService),
		errorElement: createElement(RouteError),
	},
	{
		path: "/data-deletion",
		Component: withSuspense(DataDeletion),
		errorElement: createElement(RouteError),
	},
	{
		path: "/pricing",
		Component: withSuspense(Pricing),
		errorElement: createElement(RouteError),
	},
	{
		// Buyer-facing storefront: public like /pricing. The backend enforces
		// publication, tenant gating and checkout validation server-side.
		path: "/store/:slug",
		Component: withSuspense(StorefrontBuyer),
		errorElement: createElement(RouteError),
	},
	{
		// Customer receipt/tracking: the unguessable checkout token is the
		// capability; sequential order numbers alone never resolve.
		path: "/store/:slug/receipt/:token",
		Component: withSuspense(StorefrontReceiptPage),
		errorElement: createElement(RouteError),
	},
	{
		path: "/",
		Component: withSuspense(LandingPage),
		loader: rootLoader,
		errorElement: createElement(RouteError),
	},
	{
		path: "/signup",
		Component: withSuspense(Signup),
		loader: signupLoader,
		errorElement: createElement(RouteError),
	},
	{
		// Standalone — must NOT be inside DashboardLayout so the popup loads only the
		// spinner + postMessage handler, not the full authenticated app shell.
		path: "/channels/oauth-callback",
		Component: withSuspense(OAuthCallbackPage),
	},
	{
		Component: withSuspense(DashboardLayout),
		loader: protectedLoader,
		errorElement: createElement(RouteError),
		children: [
			{ path: "/dashboard", Component: withSuspense(Dashboard) },
			{ path: "/inbox", Component: withSuspense(UnifiedInbox) },
			{ path: "/channels", loader: () => redirect("/manage-shop/channels") },
			{
				path: "/manage-shop",
				Component: withSuspense(ManageShop),
				children: [
					{ index: true, Component: withSuspense(SettingsHub) },
					{ path: "business-info", Component: withSuspense(BusinessFaqWorkspace) },
					{ path: "channels", Component: withSuspense(ChannelsOverview) },
					{ path: "channels/:channelId", Component: withSuspense(ChannelDetail) },
					{ path: "automation", Component: withSuspense(BusinessAutomationDefaults) },
					{ path: "chat-settings", loader: () => redirect("/manage-shop/channels") },
					{ path: "delivery-settings", Component: withSuspense(DeliverySettings) },
					{ path: "payment-settings", Component: withSuspense(PaymentWorkspace) },
					{ path: "notifications", Component: withSuspense(NotificationSettings) },
					{ path: "faqs", Component: withSuspense(BusinessFaqWorkspace) },
					{ path: "storefront", Component: withSuspense(StorefrontManager) },
				],
			},
			{ path: "/products", Component: withSuspense(Products) },
			{ path: "/products/add", Component: withSuspense(AddProduct) },
			{ path: "/products/:productId", Component: withSuspense(ProductDetails) },
			{ path: "/products/:productId/edit", Component: withSuspense(AddProduct) },
			{ path: "/categories", Component: withSuspense(Categories) },
			{ path: "/categories/create", Component: withSuspense(CategoryDetails) },
			{ path: "/categories/:categoryId", Component: withSuspense(CategoryDetails) },
			{ path: "/categories/:categoryId/edit", Component: withSuspense(CategoryDetails) },
			{ path: "/categories/:categoryId/:subcategoryId", Component: withSuspense(SubcategoryDetails) },
			{ path: "/orders", Component: withSuspense(Orders) },
			{ path: "/customers", Component: withSuspense(Customers) },
			{ path: "/customers/:customerId", Component: withSuspense(CustomerDetailPage) },
			// M12 D8 (SF-15): Storefront promoted to a first-class workspace
			// destination rendering the same manager. /manage-shop/storefront
			// stays intact so existing bookmarks and the Settings hub keep working.
			{ path: "/storefront", Component: withSuspense(StorefrontManager) },
			{ path: "/knowledge", loader: () => redirect("/manage-shop/faqs") },
			// Retired reports route: redirect bookmarks safely to the action-first dashboard.
			{ path: "/reports", loader: () => redirect("/dashboard") },
			{ path: "/reports/*", loader: () => redirect("/dashboard") },
			{ path: "/audit-logs", Component: withSuspense(AuditLogs) },
			{ path: "/subscription", Component: withSuspense(Subscription) },
			// Hidden, not deleted: retired add-on paths redirect like /more so old
			// bookmarks land on the dashboard instead of a dead-end NotFound.
			{ path: "/addons", loader: () => redirect("/dashboard") },
			{ path: "/addons/ads-studio", loader: () => redirect("/dashboard") },
			{ path: "/addons/storefront", loader: () => redirect("/dashboard") },
			{ path: "/addons/*", loader: () => redirect("/dashboard") },
			{ path: "/more", loader: () => redirect("/dashboard") },
			// Hidden, not deleted: the retired team-users path redirects like
			// /addons and /more so old bookmarks land on the dashboard instead
			// of a dead-end 404-everywhere page (D-A3-7; A0 decision pending
			// founder review).
			{ path: "/team/users", loader: () => redirect("/dashboard") },
		],
	},
	{
		path: "/settings/channels",
		loader: () => redirect("/manage-shop/channels"),
	},
	{
		path: "/app",
		loader: legacyAppPathLoader,
	},
	{
		path: "/app/*",
		loader: legacyAppPathLoader,
	},
	{
		// EasyModerator operations admin panel. Must be logged in (protectedLoader)
		// AND hold a platform_role (PlatformAdminRoute). Backend requirePlatformAdmin
		// is the real authority; this guard is UX only.
		path: "/admin",
		loader: protectedLoader,
		errorElement: createElement(RouteError),
		Component: withSuspense((props: Record<string, never>) =>
			createElement(PlatformAdminRoute, null, createElement(AdminLayout, props))
		),
		children: [
			{ index: true, Component: withSuspense(AdminDashboard) },
			{ path: "shops", Component: withSuspense(AdminShops) },
			{ path: "shops/:shopId", Component: withSuspense(AdminShopDetail) },
			{ path: "audit-logs", Component: withSuspense(AdminAuditLogs) },
		],
	},
	{
		path: "*",
		Component: withSuspense(NotFound),
	},
]);
