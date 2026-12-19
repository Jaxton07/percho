/** Opaque identity scoped to the current LAN service; never a filesystem path. */
export interface LanNavigationProject {
	id: string;
	name: string;
	kind: "daily" | "project";
	/** Directory exists and is a locally selectable target; first send still checks trust. */
	canCreate?: boolean;
	/** Display-only disambiguator for projects with identical names. */
	ordinal?: number;
}

export interface LanNavigationProjects {
	projects: LanNavigationProject[];
}

export interface LanNavigationSession {
	sessionId: string;
	projectId: string;
	name: string;
	status: "working" | "approval" | "idle";
}

export interface LanNavigationPage {
	sessions: LanNavigationSession[];
	nextCursor?: string;
}

export interface LanNavigationSessionProject {
	/** A readable session need not belong to a visible navigation group. */
	projectId: string | null;
}
