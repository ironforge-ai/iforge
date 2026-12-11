"use client";

import { SignIn } from "@clerk/tanstack-react-start";
import { authPageClasses } from "@iforge/shared/ui";
import { env } from "@/lib/env";
import { DevAuthBypassPage } from "./dev-auth-bypass-page";

const isDevAuthBypass = env.VITE_DEV_AUTH_BYPASS;

export default function SignInPage() {
	if (isDevAuthBypass) return <DevAuthBypassPage mode="sign-in" />;

	return (
		<main className={authPageClasses.main}>
			<SignIn />
		</main>
	);
}
