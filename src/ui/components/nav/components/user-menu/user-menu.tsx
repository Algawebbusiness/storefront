"use client";

import { UserInfo } from "./components/user-info";
import { UserAvatar } from "./components/user-avatar";
import { type UserDetailsFragment } from "@/gql/graphql";
import { logout } from "@/app/actions";
import { LinkWithChannel } from "@/ui/atoms/link-with-channel";
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuItem,
	DropdownMenuSeparator,
	DropdownMenuTrigger,
} from "@/ui/components/ui/dropdown-menu";

type Props = {
	user: UserDetailsFragment;
};

const itemClassName =
	"block w-full cursor-pointer px-4 py-2 text-start text-sm font-medium text-neutral-500 hover:text-neutral-700 focus:bg-neutral-100";

/**
 * Account dropdown in the header. Built on the shared Radix DropdownMenu
 * (already used across the UI) instead of a second menu library.
 */
export function UserMenu({ user }: Props) {
	return (
		<DropdownMenu modal={false}>
			<DropdownMenuTrigger className="relative flex rounded-full bg-neutral-200 text-sm focus:ring-2 focus:ring-white focus:ring-offset-2 focus:ring-offset-neutral-800 focus:outline-hidden">
				<span className="sr-only">Open user menu</span>
				<UserAvatar user={user} />
			</DropdownMenuTrigger>
			<DropdownMenuContent align="end" className="w-48 rounded-none bg-white p-0 text-start">
				<UserInfo user={user} />
				<DropdownMenuSeparator className="my-0" />
				<div className="flex flex-col px-1 py-1">
					<DropdownMenuItem asChild className={itemClassName}>
						<LinkWithChannel href="/account">My account</LinkWithChannel>
					</DropdownMenuItem>
					<DropdownMenuItem asChild className={itemClassName}>
						<LinkWithChannel href="/account/orders">My orders</LinkWithChannel>
					</DropdownMenuItem>
				</div>
				<DropdownMenuSeparator className="my-0" />
				<div className="flex flex-col px-1 py-1">
					<form action={logout} className="w-full">
						<DropdownMenuItem asChild className={itemClassName}>
							<button type="submit">Log Out</button>
						</DropdownMenuItem>
					</form>
				</div>
			</DropdownMenuContent>
		</DropdownMenu>
	);
}
