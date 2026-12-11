"use client";

import {
  acceptInvitationResponseSchema,
  type InvitationPreview,
  invitationPreviewResponseSchema,
} from "@syncspace/contracts";
import NextLink from "next/link";
import { useRouter } from "next/navigation";
import { useCallback, useEffect, useLayoutEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { EmptyState, Skeleton } from "@/components/ui/feedback";
import { Surface } from "@/components/ui/surface";
import { callApi, describeError } from "../api-client";
import { FormAlert } from "../form-alert";
import { clearStoredInvitation, readStoredInvitation, storeInvitation } from "./storage";

type State =
  | { status: "starting" }
  | { status: "none" }
  | { status: "signedOut" }
  | { status: "loading" }
  | { status: "preview"; preview: InvitationPreview }
  | { status: "alreadyMember"; workspace: { id: string; name: string } }
  | { status: "invalid"; message: string }
  | { status: "error"; message: string };

/**
 * The join flow (API.md §4.4). The credential arrives in the URL fragment.
 * Before anything else it moves to `sessionStorage` and the fragment is
 * removed from the address bar, so it is not left in history, bookmarks or
 * screenshots. It is only ever sent in request bodies.
 */
export function InviteFlow({ signedIn }: { signedIn: boolean }) {
  const router = useRouter();
  const [state, setState] = useState<State>({ status: "starting" });
  const [credential, setCredential] = useState<string | null>(null);
  const [read, setRead] = useState(false);
  const [joining, setJoining] = useState(false);
  const [joinError, setJoinError] = useState<string | undefined>();

  // The inline script on the page (`fragment-script.ts`) has normally moved
  // the credential already, before hydration. This repeats it in case the
  // fragment changed after load (a second link pasted into the same tab).
  useLayoutEffect(() => {
    const fromFragment = window.location.hash.slice(1);
    if (fromFragment !== "") {
      storeInvitation(fromFragment);
      window.history.replaceState(window.history.state, "", window.location.pathname);
    }
    setCredential(readStoredInvitation());
    setRead(true);
  }, []);

  const preview = useCallback(async (token: string) => {
    setState({ status: "loading" });
    const result = await callApi("/api/v1/invitations/preview", {
      method: "POST",
      body: { token },
    });
    if (!result.ok) {
      if (result.error.code === "INVITATION_INVALID") {
        clearStoredInvitation();
        setState({ status: "invalid", message: result.error.message });
      } else {
        setState({ status: "error", message: describeError(result.error) });
      }
      return;
    }
    const data = invitationPreviewResponseSchema.parse(result.data).data;
    if (data.alreadyMember) {
      clearStoredInvitation();
      setState({ status: "alreadyMember", workspace: data.workspace });
    } else {
      setState({ status: "preview", preview: data });
    }
  }, []);

  useEffect(() => {
    if (!read) return;
    if (credential === null) {
      setState({ status: "none" });
      return;
    }
    if (!signedIn) {
      setState({ status: "signedOut" });
      return;
    }
    void preview(credential);
  }, [read, credential, signedIn, preview]);

  async function join() {
    if (credential === null) return;
    setJoining(true);
    setJoinError(undefined);
    const result = await callApi("/api/v1/invitations/accept", {
      method: "POST",
      body: { token: credential },
    });
    setJoining(false);
    if (result.ok) {
      clearStoredInvitation();
      const workspace = acceptInvitationResponseSchema.parse(result.data).data;
      router.push(`/w/${workspace.id}`);
      router.refresh();
      return;
    }
    if (result.error.code === "INVITATION_INVALID") {
      clearStoredInvitation();
      setState({ status: "invalid", message: result.error.message });
      return;
    }
    if (result.error.code === "ALREADY_MEMBER" && state.status === "preview") {
      clearStoredInvitation();
      setState({ status: "alreadyMember", workspace: state.preview.workspace });
      return;
    }
    setJoinError(describeError(result.error));
  }

  return (
    <div className="flex flex-col gap-5">
      {(state.status === "starting" || state.status === "loading") && (
        <div aria-busy="true" className="flex flex-col gap-3">
          <span className="sr-only" role="status">
            Opening the invitation
          </span>
          <Skeleton className="h-7 w-2/3" />
          <Skeleton className="h-24" />
        </div>
      )}

      {state.status === "none" && (
        <>
          <h1 className="text-xl font-semibold tracking-tight">No invitation to open</h1>
          <EmptyState
            title="Open the link you were sent"
            description="Invitation links start with this address and end with a long code. Open the whole link again."
          />
        </>
      )}

      {state.status === "signedOut" && (
        <>
          <div className="flex flex-col gap-1">
            <h1 className="text-xl font-semibold tracking-tight">You have been invited</h1>
            <p className="text-base text-ink-muted">
              Sign in, or create an account, to see the invitation and join. It is kept in this tab
              until then, so you will not need the link again.
            </p>
          </div>
          <Surface className="flex flex-col gap-3 sm:flex-row">
            <Button asChild variant="primary" size="lg">
              <NextLink href="/sign-up?next=/invite">Create an account</NextLink>
            </Button>
            <Button asChild variant="secondary" size="lg">
              <NextLink href="/sign-in?next=/invite">Sign in</NextLink>
            </Button>
          </Surface>
        </>
      )}

      {state.status === "preview" && (
        <>
          <div className="flex flex-col gap-1">
            <p className="text-sm text-ink-muted">{state.preview.organization.name}</p>
            <h1 className="text-xl font-semibold tracking-tight">
              Join {state.preview.workspace.name}
            </h1>
          </div>
          <Surface className="flex flex-col gap-4">
            <p className="text-base">
              You are invited to join <strong>{state.preview.workspace.name}</strong> in{" "}
              {state.preview.organization.name} as a {state.preview.role}.
            </p>
            <FormAlert message={joinError} />
            <div>
              <Button variant="primary" size="lg" loading={joining} onClick={() => void join()}>
                Join workspace
              </Button>
            </div>
          </Surface>
        </>
      )}

      {state.status === "alreadyMember" && (
        <>
          <h1 className="text-xl font-semibold tracking-tight">You are already a member</h1>
          <EmptyState
            title={`You are in ${state.workspace.name}`}
            description="This invitation was not used."
            action={
              <Button asChild variant="primary">
                <NextLink href={`/w/${state.workspace.id}`}>Open the workspace</NextLink>
              </Button>
            }
          />
        </>
      )}

      {state.status === "invalid" && (
        <>
          <h1 className="text-xl font-semibold tracking-tight">This invitation cannot be used</h1>
          <EmptyState title="Ask for a new link" description={state.message} />
        </>
      )}

      {state.status === "error" && (
        <>
          <h1 className="text-xl font-semibold tracking-tight">Could not open the invitation</h1>
          <FormAlert message={state.message} />
          <div>
            <Button onClick={() => credential !== null && void preview(credential)}>
              Try again
            </Button>
          </div>
        </>
      )}
    </div>
  );
}
