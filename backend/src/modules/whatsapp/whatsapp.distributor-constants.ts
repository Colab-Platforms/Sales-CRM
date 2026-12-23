// The names the distributor follow-up automation depends on. Kept in their own file (no imports) so the messaging service, the follow-up service and the template definitions can all
// use them without importing each other.

export const DISTRIBUTOR_FOLLOWUP_TEMPLATE_NAME = "distributor_followup";
/** The name of the APPROVED second template, exactly as it exists in Meta and in the CRM's template list. (The first version of the automation looked for "distributor_information", which does not exist - so every tap was blocked.) */
export const DISTRIBUTOR_INFO_TEMPLATE_NAME = "_distributor_information_2nd_template";
/** The stable payload sent with the "Yes, I'm Interested" button and returned by Meta's webhook when it is tapped. */
export const DISTRIBUTOR_INTERESTED_PAYLOAD = "DISTRIBUTOR_INTERESTED";
export const DISTRIBUTOR_INTERESTED_LABEL = "Yes, I'm Interested";
/** The existing Google Drive folder holding the Distributor Information documents (supplied by the business - never change it here without them). */
export const DISTRIBUTOR_INFO_URL = "https://drive.google.com/drive/folders/13i4j0cADmYaUb7hGiRUWT2fPMuhhcPgy";
