# App Connect and ServiceNow

ServiceNow is an IT service and operations management company that helps companies automate IT business processes. The ServiceNow integration powered by App Connect comes with these unique capabilities:

* Automatically log calls for external AND internal calls
* Archive call recordings directly in ServiceNow for enhanced compliance
* Supports both ServiceNow cloud and on-prem solutions

RingCentral supports ServiceNow via a trusted third-party vendor [Gate6](https://gate6.com/).

!!! money "As a third-party integration, the ServiceNow integration comes at an additional cost"

## Install the extension

If you have not already done so, begin by [installing App Connect](../getting-started.md) from the Chrome web store. 

## Setup App Connect

![Gate6 Logo](../img/vendor-gate6.png){ .mw-250 .float-right }
To get and running with ServiceNow using App Connect, please contact Gate6 directly to discuss pricing, licensing, and onboarding procedures. 

[Contact Gate6](https://www.gate6.com/contact-us/){ .md-button .md-button--primary}

## Link calls to Customer Service cases

If you use ServiceNow Customer Service Management (CSM), App Connect can link each logged call to the caller's case, so the call shows in the case history and not only on the contact.

This feature is off by default. To turn it on for your account, contact Gate6.

When a call is logged (manually or automatically), App Connect looks at the caller's cases and picks one:

1. If the contact has **one open case**, the call is linked to it.
2. If the contact has **several open cases**, the call is linked to the case assigned to the agent who handled the call. If none is assigned to that agent, it is linked to the most recently updated open case.
3. If the contact has **no open case**, the call is linked to a case closed or resolved in the last 3 days.
4. If no case matches, the call is logged on the contact only, as before.

The linked case gets a work note with the call details (direction, time, duration, result, agent and recording link) and the reason that case was chosen. If a call was linked to the wrong case, remove the link from the case's Interactions list. If the recording becomes available after the call was logged, it is added to the case as a separate note.

!!! note "Limitations"
    * Cases are matched on the case's **Contact** field (business-to-business cases). Business-to-consumer cases that use the Consumer field, and cases with only an Account, are not linked.
    * SMS and other messages are not linked to cases.
    * The case note includes the recording link only if "Attach call recording link" is turned on in your App Connect call log settings.
