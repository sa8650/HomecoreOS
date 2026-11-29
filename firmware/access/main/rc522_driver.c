#include "rc522_driver.h"
#include <string.h>
#include "driver/gpio.h"
#include "driver/spi_master.h"
#include "esp_log.h"
#include "esp_rom_sys.h"

static const char *TAG = "hc_rc522";

// MFRC522 Registers
#define RC522_REG_COMMAND       0x01
#define RC522_REG_COM_IEN       0x02
#define RC522_REG_COM_IRQ       0x04
#define RC522_REG_DIV_IRQ       0x05
#define RC522_REG_ERROR         0x06
#define RC522_REG_FIFO_DATA     0x09
#define RC522_REG_FIFO_LEVEL    0x0A
#define RC522_REG_CONTROL       0x0C
#define RC522_REG_BIT_FRAMING   0x0D
#define RC522_REG_MODE          0x11
#define RC522_REG_TX_CONTROL    0x14
#define RC522_REG_TX_ASK        0x15
#define RC522_REG_CRC_RESULT_H  0x21
#define RC522_REG_CRC_RESULT_L  0x22
#define RC522_REG_T_MODE        0x2A
#define RC522_REG_T_PRESCALER   0x2B
#define RC522_REG_T_RELOAD_H    0x2C
#define RC522_REG_T_RELOAD_L    0x2D
#define RC522_REG_VERSION       0x37

// MFRC522 Commands
#define PCD_IDLE                0x00
#define PCD_CALC_CRC            0x03
#define PCD_TRANSCEIVE          0x0C
#define PCD_SOFT_RESET          0x0F

// ISO14443A PICC Commands
#define PICC_CMD_REQA           0x26
#define PICC_CMD_SEL_CL1        0x93
#define PICC_CMD_SEL_CL2        0x95
#define PICC_CMD_HLTA           0x50
#define PICC_CASCADE_TAG        0x88

static spi_device_handle_t s_spi_dev = NULL;
static bool s_bus_initialized = false;
static int s_rst_gpio = -1;
static bool s_ready = false;

static esp_err_t rc522_write_reg(uint8_t reg, uint8_t val) {
    if (!s_spi_dev) return ESP_ERR_INVALID_STATE;
    uint8_t tx[2] = {(uint8_t)((reg << 1) & 0x7E), val};
    spi_transaction_t t;
    memset(&t, 0, sizeof(t));
    t.length = 16;
    t.tx_buffer = tx;
    return spi_device_polling_transmit(s_spi_dev, &t);
}

static esp_err_t rc522_read_reg(uint8_t reg, uint8_t *out_val) {
    if (!s_spi_dev || !out_val) return ESP_ERR_INVALID_STATE;
    uint8_t tx[2] = {(uint8_t)(((reg << 1) & 0x7E) | 0x80), 0x00};
    uint8_t rx[2] = {0, 0};
    spi_transaction_t t;
    memset(&t, 0, sizeof(t));
    t.length = 16;
    t.tx_buffer = tx;
    t.rx_buffer = rx;
    esp_err_t err = spi_device_polling_transmit(s_spi_dev, &t);
    if (err == ESP_OK) *out_val = rx[1];
    return err;
}

static void rc522_set_bits(uint8_t reg, uint8_t mask) {
    uint8_t v = 0;
    if (rc522_read_reg(reg, &v) == ESP_OK) {
        rc522_write_reg(reg, (uint8_t)(v | mask));
    }
}

static void rc522_clear_bits(uint8_t reg, uint8_t mask) {
    uint8_t v = 0;
    if (rc522_read_reg(reg, &v) == ESP_OK) {
        rc522_write_reg(reg, (uint8_t)(v & (~mask)));
    }
}

static bool rc522_calc_crc(const uint8_t *data, size_t len, uint8_t out_crc[2]) {
    rc522_write_reg(RC522_REG_COMMAND, PCD_IDLE);
    rc522_clear_bits(RC522_REG_DIV_IRQ, 0x04);
    rc522_set_bits(RC522_REG_FIFO_LEVEL, 0x80);
    for (size_t i = 0; i < len; i++) {
        rc522_write_reg(RC522_REG_FIFO_DATA, data[i]);
    }
    rc522_write_reg(RC522_REG_COMMAND, PCD_CALC_CRC);
    for (int wait = 0; wait < 60; wait++) {
        uint8_t irq = 0;
        if (rc522_read_reg(RC522_REG_DIV_IRQ, &irq) == ESP_OK && (irq & 0x04)) {
            rc522_read_reg(RC522_REG_CRC_RESULT_L, &out_crc[0]);
            rc522_read_reg(RC522_REG_CRC_RESULT_H, &out_crc[1]);
            return true;
        }
        esp_rom_delay_us(80);
    }
    return false;
}

static bool rc522_transceive(
    const uint8_t *send_data,
    size_t send_len,
    uint8_t tx_last_bits,
    uint8_t *back_data,
    size_t back_cap,
    size_t *out_back_len
) {
    rc522_write_reg(RC522_REG_COMMAND, PCD_IDLE);
    rc522_write_reg(RC522_REG_COM_IEN, 0x77 | 0x80);
    rc522_clear_bits(RC522_REG_COM_IRQ, 0x80);
    rc522_set_bits(RC522_REG_FIFO_LEVEL, 0x80);

    for (size_t i = 0; i < send_len; i++) {
        rc522_write_reg(RC522_REG_FIFO_DATA, send_data[i]);
    }

    rc522_write_reg(RC522_REG_BIT_FRAMING, tx_last_bits & 0x07);
    rc522_write_reg(RC522_REG_COMMAND, PCD_TRANSCEIVE);
    rc522_set_bits(RC522_REG_BIT_FRAMING, 0x80);

    bool completed = false;
    for (int wait = 0; wait < 100; wait++) {
        uint8_t irq = 0;
        if (rc522_read_reg(RC522_REG_COM_IRQ, &irq) != ESP_OK) return false;
        if (irq & 0x30) { // RxIRq or IdleIRq
            completed = true;
            break;
        }
        if (irq & 0x01) { // TimerIRq timeout
            return false;
        }
        esp_rom_delay_us(120);
    }
    rc522_clear_bits(RC522_REG_BIT_FRAMING, 0x80);
    if (!completed) return false;

    uint8_t err_reg = 0;
    if (rc522_read_reg(RC522_REG_ERROR, &err_reg) != ESP_OK) return false;
    if (err_reg & 0x1B) return false; // BufferOvfl, CollErr, ParityErr, ProtocolErr

    uint8_t fifo_lvl = 0;
    if (rc522_read_reg(RC522_REG_FIFO_LEVEL, &fifo_lvl) != ESP_OK) return false;
    if (out_back_len) *out_back_len = fifo_lvl;
    if (back_data && fifo_lvl > 0) {
        size_t to_read = fifo_lvl <= back_cap ? fifo_lvl : back_cap;
        for (size_t i = 0; i < to_read; i++) {
            rc522_read_reg(RC522_REG_FIFO_DATA, &back_data[i]);
        }
    }
    return true;
}

static void rc522_halt_picc(void) {
    uint8_t cmd[4] = {PICC_CMD_HLTA, 0x00, 0x00, 0x00};
    if (rc522_calc_crc(cmd, 2, &cmd[2])) {
        size_t rx_len = 0;
        rc522_transceive(cmd, 4, 0, NULL, 0, &rx_len);
    }
}

void hc_rc522_deinit(void) {
    s_ready = false;
    if (s_spi_dev) {
        spi_bus_remove_device(s_spi_dev);
        s_spi_dev = NULL;
    }
    if (s_bus_initialized) {
        spi_bus_free(SPI2_HOST);
        s_bus_initialized = false;
    }
}

bool hc_rc522_self_test_version(uint8_t *out_version_reg) {
    uint8_t ver = 0;
    if (rc522_read_reg(RC522_REG_VERSION, &ver) != ESP_OK) {
        if (out_version_reg) *out_version_reg = 0;
        return false;
    }
    if (out_version_reg) *out_version_reg = ver;
    // Known NXP MFRC522 / FM17522 silicon version bytes (0x90, 0x91, 0x92, 0x88, 0x12)
    return (ver != 0x00 && ver != 0xFF);
}

esp_err_t hc_rc522_init(const hc_rc522_pins_t *pins, uint8_t *out_version_reg) {
    if (!pins) return ESP_ERR_INVALID_ARG;
    hc_rc522_deinit();

    s_rst_gpio = pins->rst_gpio;
    gpio_config_t rst_cfg = {
        .pin_bit_mask = (1ULL << pins->rst_gpio),
        .mode = GPIO_MODE_OUTPUT,
        .pull_up_en = GPIO_PULLUP_DISABLE,
        .pull_down_en = GPIO_PULLDOWN_DISABLE,
        .intr_type = GPIO_INTR_DISABLE,
    };
    esp_err_t err = gpio_config(&rst_cfg);
    if (err != ESP_OK) return err;

    // Hardware pulse reset
    gpio_set_level((gpio_num_t)s_rst_gpio, 0);
    esp_rom_delay_us(2000);
    gpio_set_level((gpio_num_t)s_rst_gpio, 1);
    esp_rom_delay_us(5000);

    spi_bus_config_t buscfg = {
        .mosi_io_num = pins->mosi_gpio,
        .miso_io_num = pins->miso_gpio,
        .sclk_io_num = pins->sck_gpio,
        .quadwp_io_num = -1,
        .quadhd_io_num = -1,
        .max_transfer_sz = 64,
    };
    err = spi_bus_initialize(SPI2_HOST, &buscfg, SPI_DMA_CH_AUTO);
    if (err != ESP_OK) {
        ESP_LOGE(TAG, "spi_bus_initialize failed: %s", esp_err_to_name(err));
        return err;
    }
    s_bus_initialized = true;

    spi_device_interface_config_t devcfg = {
        .clock_speed_hz = 2 * 1000 * 1000, // 2 MHz conservative for jumper wires
        .mode = 0,
        .spics_io_num = pins->cs_gpio,
        .queue_size = 2,
    };
    err = spi_bus_add_device(SPI2_HOST, &devcfg, &s_spi_dev);
    if (err != ESP_OK) {
        hc_rc522_deinit();
        return err;
    }

    rc522_write_reg(RC522_REG_COMMAND, PCD_SOFT_RESET);
    esp_rom_delay_us(5000);

    // Timer: ~25 ms timeout, 100% ASK modulation, CRC preset 0x6363, antenna ON
    rc522_write_reg(RC522_REG_T_MODE, 0x8D);
    rc522_write_reg(RC522_REG_T_PRESCALER, 0x3E);
    rc522_write_reg(RC522_REG_T_RELOAD_H, 0x00);
    rc522_write_reg(RC522_REG_T_RELOAD_L, 30);
    rc522_write_reg(RC522_REG_TX_ASK, 0x40);
    rc522_write_reg(RC522_REG_MODE, 0x3D);
    rc522_set_bits(RC522_REG_TX_CONTROL, 0x03);

    uint8_t ver = 0;
    if (!hc_rc522_self_test_version(&ver)) {
        ESP_LOGW(TAG, "RC522 version register returned 0x%02X (check 3.3V & SPI wiring)", ver);
        if (out_version_reg) *out_version_reg = ver;
        s_ready = false;
        return ESP_ERR_NOT_FOUND;
    }

    if (out_version_reg) *out_version_reg = ver;
    s_ready = true;
    ESP_LOGI(TAG, "RC522 initialized on SPI2 (ver=0x%02X, SCK=%d MOSI=%d MISO=%d CS=%d RST=%d)",
             ver, pins->sck_gpio, pins->mosi_gpio, pins->miso_gpio, pins->cs_gpio, pins->rst_gpio);
    return ESP_OK;
}

bool hc_rc522_is_ready(void) {
    return s_ready && s_spi_dev != NULL;
}

static bool anticoll_and_select_cascade(uint8_t sel_cmd, uint8_t cl_bytes[5], uint8_t *out_sak) {
    uint8_t req[2] = {sel_cmd, 0x20};
    uint8_t back[8] = {0};
    size_t back_len = 0;
    if (!rc522_transceive(req, 2, 0, back, sizeof(back), &back_len) || back_len != 5) {
        return false;
    }
    uint8_t bcc = (uint8_t)(back[0] ^ back[1] ^ back[2] ^ back[3]);
    if (bcc != back[4]) return false;
    memcpy(cl_bytes, back, 5);

    uint8_t sel_pkt[9] = {sel_cmd, 0x70, back[0], back[1], back[2], back[3], back[4], 0, 0};
    if (!rc522_calc_crc(sel_pkt, 7, &sel_pkt[7])) return false;

    uint8_t sak_buf[4] = {0};
    size_t sak_len = 0;
    if (!rc522_transceive(sel_pkt, 9, 0, sak_buf, sizeof(sak_buf), &sak_len) || sak_len < 1) {
        return false;
    }
    if (out_sak) *out_sak = sak_buf[0];
    return true;
}

bool hc_rc522_poll_uid(uint8_t *out_uid, size_t out_cap, size_t *out_uid_len) {
    if (!s_ready || !out_uid || out_cap < 7 || !out_uid_len) return false;

    uint8_t reqa = PICC_CMD_REQA;
    uint8_t atqa[4] = {0};
    size_t atqa_len = 0;
    if (!rc522_transceive(&reqa, 1, 7, atqa, sizeof(atqa), &atqa_len) || atqa_len != 2) {
        return false;
    }

    uint8_t cl1[5] = {0};
    uint8_t sak1 = 0;
    if (!anticoll_and_select_cascade(PICC_CMD_SEL_CL1, cl1, &sak1)) {
        return false;
    }

    if (cl1[0] == PICC_CASCADE_TAG && (sak1 & 0x04)) {
        uint8_t cl2[5] = {0};
        uint8_t sak2 = 0;
        if (!anticoll_and_select_cascade(PICC_CMD_SEL_CL2, cl2, &sak2)) {
            return false;
        }
        out_uid[0] = cl1[1];
        out_uid[1] = cl1[2];
        out_uid[2] = cl1[3];
        out_uid[3] = cl2[0];
        out_uid[4] = cl2[1];
        out_uid[5] = cl2[2];
        out_uid[6] = cl2[3];
        *out_uid_len = 7;
    } else {
        out_uid[0] = cl1[0];
        out_uid[1] = cl1[1];
        out_uid[2] = cl1[2];
        out_uid[3] = cl1[3];
        *out_uid_len = 4;
    }

    rc522_halt_picc();
    return true;
}
