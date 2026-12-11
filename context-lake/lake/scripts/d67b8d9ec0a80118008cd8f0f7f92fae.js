autoCloseIncidents();

function autoCloseIncidents() {
    var ps = gs.getProperty('glide.ui.autoclose.time');
    var pn = parseInt(ps);

    if (pn > 0) {
        var scheduleId = "cc635f875324031004e428e230e5e6c3"; //24 hour schedule

        var schedule = new GlideSchedule();
        schedule.load(scheduleId);

        var businessDayMs = pn * 24 * 60 * 60 * 1000;
        var now = new GlideDateTime();
        var baseOnResolvedAt = gs.getProperty('com.snc.incident.autoclose.basedon.resolved_at', 'false') === 'true';

        var gr = new GlideRecord('incident');
        gr.addQuery('incident_state', IncidentState.RESOLVED);

         if (gr.isValidField('major_incident_state')) {
            var mim = gr.addNullQuery('major_incident_state');
            mim.addOrCondition('major_incident_state', '!=', new sn_major_inc_mgmt.MajorIncidentTriggerRulesSNC().MAJOR_INCIDENT_STATE.ACCEPTED);
        }
        if (pm.isActive('com.sn_ot_inc_mgmt')) {
            gr.addEncodedQuery('sys_class_nameNOT IN' + new TableUtils('sn_ot_incident').getAllExtensions().toArray().join());
        }

        gr.query();

        var incidentCallerMap = {};
        var incidentSysIds = [];
        var referenceField = baseOnResolvedAt ? 'resolved_at' : 'sys_updated_on';

        while (gr.next()) {
            var sysId = gr.getUniqueValue();
            var caller_gr = gr.caller_id.getRefRecord();

            incidentCallerMap[sysId] = {
                caller: caller_gr.isValidRecord() ? caller_gr.user_name.toString() : '',
                referenceDate: gr.getValue(referenceField)
            };
            incidentSysIds.push(sysId);
        }

        if (incidentSysIds.length === 0) {
            gs.info('Incident autoclose: No incidents to process');
            return;
        }

        var latestCallerComments = {};
        var journal = new GlideRecordSecure('sys_journal_field');
        journal.addQuery('element_id', 'IN', incidentSysIds.join(','));
        journal.addQuery('element', 'comments');
        journal.orderByDesc('sys_created_on');
        journal.query();

        while (journal.next()) {
            var incidentId = journal.getValue('element_id');
            var commentCreator = journal.getValue('sys_created_by');
            var commentDate = journal.getValue('sys_created_on');
            var incidentInfo = incidentCallerMap[incidentId];

            if (incidentInfo && commentCreator === incidentInfo.caller && commentDate > incidentInfo.referenceDate) {
                if (!latestCallerComments[incidentId]) {
                    latestCallerComments[incidentId] = commentDate;
                }
            }
        }

        var incidentsToClose = [];
        for (var incidentId in incidentCallerMap) {
            try {
                incidentInfo = incidentCallerMap[incidentId];

                var effectiveDate;
                if (latestCallerComments[incidentId]) {
                    effectiveDate = new GlideDateTime(latestCallerComments[incidentId]);
                } else {
                    effectiveDate = new GlideDateTime(incidentInfo.referenceDate);
                }

                var duration = schedule.duration(effectiveDate, now);
                var elapsedBusinessMs = duration.getNumericValue();

                if (elapsedBusinessMs >= businessDayMs) {
                    incidentsToClose.push(incidentId);
                }
            } catch (e) {
                gs.error('Incident autoclose: Error evaluating incident (sys_id: ' + incidentId + '): ' + e);
            }
        }

        if (incidentsToClose.length > 0) {
            var incidentGR = new GlideRecord('incident');
            incidentGR.addQuery('sys_id', 'IN', incidentsToClose.join(','));
            incidentGR.query();

            while (incidentGR.next()) {
                try {
                    gs.info('incident autoclose: Closing incident ' + incidentGR.number +
                        ' (sys_id: ' + incidentGR.getUniqueValue() + ')');

                    incidentGR.incident_state = IncidentState.CLOSED;
                    incidentGR.state = IncidentState.CLOSED;
                    incidentGR.comments = sn_i18n.Message.getMessage("global", "Incident auto-closed after {days} business days in Resolved state with no caller response", {
                        days: pn
                    });
                    incidentGR.active = false;
                    incidentGR.closed_by = incidentGR.resolved_by;
                    incidentGR.update();
                } catch (e) {
                    gs.error('Incident autoclose: Error closing incident ' + incidentGR.number + ': ' + e);
                }
            }
        }
    }
}