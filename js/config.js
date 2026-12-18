// Where the clock's data lives. Both values are public by design: the key below is Supabase's
// "publishable" key, which can do nothing on its own. Every read and write needs a person's
// login, and the database's own rules decide what that person may see.
// No secret ever goes in this file or anywhere else in this repository.
window.CLOCK_CONFIG = {
  url: "https://qtcoqtwrljioghvgbuzy.supabase.co",
  publishableKey: "sb_publishable_1PV24rQHbFpa3a7Bk2qFrw_VV0mmFh6",
  loginDomain: "clock.firstlightlandscaping.co.uk",
};
