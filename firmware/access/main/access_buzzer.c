#include "access_buzzer.h"
#include "driver/ledc.h"
#include "esp_log.h"
#include "esp_timer.h"

static const char *TAG = "hc_buzzer";

#define BUZZER_TIMER     LEDC_TIMER_1
#define BUZZER_MODE      LEDC_LOW_SPEED_MODE
#define BUZZER_CHANNEL   LEDC_CHANNEL_2
#define BUZZER_DUTY_ON   512 // 50% of 10-bit resolution (1024)

static int s_buzzer_gpio = -1;
static bool s_ready = false;
static esp_timer_handle_t s_step_timer = NULL;
static hc_buzzer_plan_t s_active_plan = {0};
static uint8_t s_step_idx = 0;
static bool s_in_tone = false;

static void buzzer_tone_off(void) {
    if (!s_ready) return;
    ledc_set_duty(BUZZER_MODE, BUZZER_CHANNEL, 0);
    ledc_update_duty(BUZZER_MODE, BUZZER_CHANNEL);
}

static void buzzer_tone_on(uint16_t freq_hz) {
    if (!s_ready || freq_hz == 0) {
        buzzer_tone_off();
        return;
    }
    ledc_set_freq(BUZZER_MODE, BUZZER_TIMER, freq_hz);
    ledc_set_duty(BUZZER_MODE, BUZZER_CHANNEL, BUZZER_DUTY_ON);
    ledc_update_duty(BUZZER_MODE, BUZZER_CHANNEL);
}

static void buzzer_timer_cb(void *arg) {
    (void)arg;
    if (!s_ready) return;

    if (s_in_tone) {
        buzzer_tone_off();
        s_in_tone = false;
        uint16_t pause_ms = s_active_plan.steps[s_step_idx].pause_ms;
        s_step_idx++;
        if (s_step_idx < s_active_plan.step_count) {
            uint64_t wait_us = (uint64_t)(pause_ms > 0 ? pause_ms : 15) * 1000ULL;
            esp_timer_start_once(s_step_timer, wait_us);
        }
        return;
    }

    if (s_step_idx >= s_active_plan.step_count) {
        buzzer_tone_off();
        return;
    }

    const hc_buzzer_step_t *step = &s_active_plan.steps[s_step_idx];
    buzzer_tone_on(step->freq_hz);
    s_in_tone = true;
    esp_timer_start_once(s_step_timer, (uint64_t)step->on_ms * 1000ULL);
}

void hc_access_buzzer_deinit(void) {
    if (s_step_timer) {
        esp_timer_stop(s_step_timer);
        esp_timer_delete(s_step_timer);
        s_step_timer = NULL;
    }
    if (s_ready) {
        buzzer_tone_off();
        ledc_stop(BUZZER_MODE, BUZZER_CHANNEL, 0);
    }
    s_ready = false;
    s_buzzer_gpio = -1;
}

esp_err_t hc_access_buzzer_init(int buzzer_gpio) {
    if (buzzer_gpio < 0) return ESP_ERR_INVALID_ARG;
    hc_access_buzzer_deinit();

    ledc_timer_config_t tcfg = {
        .speed_mode = BUZZER_MODE,
        .duty_resolution = LEDC_TIMER_10_BIT,
        .timer_num = BUZZER_TIMER,
        .freq_hz = 2000,
        .clk_cfg = LEDC_AUTO_CLK,
    };
    esp_err_t err = ledc_timer_config(&tcfg);
    if (err != ESP_OK) {
        ESP_LOGE(TAG, "ledc_timer_config failed: %s", esp_err_to_name(err));
        return err;
    }

    ledc_channel_config_t ccfg = {
        .gpio_num = buzzer_gpio,
        .speed_mode = BUZZER_MODE,
        .channel = BUZZER_CHANNEL,
        .intr_type = LEDC_INTR_DISABLE,
        .timer_sel = BUZZER_TIMER,
        .duty = 0,
        .hpoint = 0,
    };
    err = ledc_channel_config(&ccfg);
    if (err != ESP_OK) {
        ESP_LOGE(TAG, "ledc_channel_config failed: %s", esp_err_to_name(err));
        return err;
    }

    esp_timer_create_args_t targs = {
        .callback = buzzer_timer_cb,
        .arg = NULL,
        .dispatch_method = ESP_TIMER_TASK,
        .name = "hc_buzz",
    };
    err = esp_timer_create(&targs, &s_step_timer);
    if (err != ESP_OK) {
        return err;
    }

    s_buzzer_gpio = buzzer_gpio;
    s_ready = true;
    ESP_LOGI(TAG, "Buzzer initialized on GPIO%d", buzzer_gpio);
    return ESP_OK;
}

bool hc_access_buzzer_is_ready(void) {
    return s_ready;
}

void hc_access_buzzer_play(hc_buzzer_pattern_t pattern) {
    if (!s_ready || !s_step_timer || pattern == HC_BUZZER_NONE) return;
    esp_timer_stop(s_step_timer);
    buzzer_tone_off();

    hc_access_build_buzzer_plan(pattern, &s_active_plan);
    if (s_active_plan.step_count == 0) return;

    s_step_idx = 0;
    s_in_tone = true;
    buzzer_tone_on(s_active_plan.steps[0].freq_hz);
    esp_timer_start_once(s_step_timer, (uint64_t)s_active_plan.steps[0].on_ms * 1000ULL);
}
