// Which notification templates are about another member (P-1033 (TRX-809)): the enqueuer of each
// passes that member as `actor` (`EnqueueNotification.actor`, `notifications.actor_user_id`), so a
// block between the recipient and them suppresses the waiting rows and deletes the inbox rows
// (`block_member()`, migration 0300). `notification-actors.test.ts` fails when a template whose
// copy names a member is in neither list below.

/** Templates about another member; the comment says who the actor is. */
export const ACTOR_TEMPLATES = [
  'N01', // the member who liked the recipient
  'N02', // the member who tapped Somewhat on the recipient
  'N03', // the match: the other member of the pair
  'N04', // the member who opened the 1-Minute Intro
  'N05', // the other member of the intro who wants to keep talking
  'N06', // the chat message's sender
  'N07', // the Direct Spec's sender
  'N23', // the member who sent the date invite
  'N24', // the member who answered the recipient's date invite
  'N31', // the member who invited the recipient to the group (set by 0300's SQL enqueue)
  'N33', // the caller
] as const;

/**
 * Templates whose copy takes a person's `name` that is not another member, so they carry no
 * actor; the comment says whose name it is.
 */
export const NAMED_NON_ACTOR_TEMPLATES = [
  'N11', // the recipient's own first name (welcome)
  'N37', // the inviting admin (or the team), not a member
  'W07', // a job applicant, mailed to the careers inbox
] as const;
