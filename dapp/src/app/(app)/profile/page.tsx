import { ProfileSettings } from "@/components/ProfileSettings";

export default function ProfilePage() {
  return (
    <>
      <div className="title-row">
        <div>
          <h1>Profile</h1>
          <p className="muted">Your name, trading defaults and favourite markets, tied to your wallet.</p>
        </div>
      </div>
      <ProfileSettings />
    </>
  );
}
